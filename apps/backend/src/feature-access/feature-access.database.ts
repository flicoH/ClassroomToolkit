import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { TeacherEntity } from '../teacher-auth/entities/teacher.entity';
import { ClassroomEntity } from '../students/entities/classroom.entity';
import { TeacherFeatureAccessEntity } from './entities/teacher-feature-access.entity';
import type { FeatureKey } from './feature-access.catalog';
import type { ReadOnlyFeatureClassroom } from './feature-access.types';

export type SaveFeatureAccessResult =
  | { status: 'not_found' }
  | { status: 'conflict' }
  | { status: 'corrupted' }
  | { status: 'unchanged'; row: TeacherFeatureAccessEntity }
  | { status: 'saved'; row: TeacherFeatureAccessEntity };

function isDuplicatePrimaryKeyError(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driverError = error.driverError as
    | { code?: string; errno?: number }
    | undefined;
  return (
    driverError?.code === 'ER_DUP_ENTRY' ||
    driverError?.errno === 1062 ||
    driverError?.code === '23505' ||
    driverError?.code === 'SQLITE_CONSTRAINT'
  );
}

@Injectable()
export class FeatureAccessDatabase {
  constructor(
    @InjectRepository(TeacherFeatureAccessEntity)
    private readonly accessRepo: Repository<TeacherFeatureAccessEntity>,
    @InjectRepository(TeacherEntity)
    private readonly teachers: Repository<TeacherEntity>,
    @InjectRepository(ClassroomEntity)
    private readonly classrooms: Repository<ClassroomEntity>,
  ) {}

  /** 检查教师账号是否存在。 */
  async teacherExists(teacherId: string): Promise<boolean> {
    return this.teachers.existsBy({ id: teacherId });
  }

  /** 读取单个教师的显式授权记录；无记录表示上线前未配置旧账号。 */
  async findByTeacherId(
    teacherId: string,
  ): Promise<TeacherFeatureAccessEntity | null> {
    return this.accessRepo.findOne({ where: { teacherId } });
  }

  /**
   * 事务内执行乐观锁保存：
   * - 首次保存将主键并发冲突转换为 409；
   * - 同版本提交完全相同的规范化列表时直接返回现状，不重复递增版本；
   * - 后续更新按 teacher_id + version 条件写入，避免丢失更新。
   */
  async saveExplicitAccess(
    teacherId: string,
    featureKeys: FeatureKey[],
    expectedVersion: number,
    adminId: string | null,
    parseExisting: (raw: unknown) => FeatureKey[] | null,
    parseExpirations: (
      raw: unknown,
    ) => Partial<Record<FeatureKey, string>> | null | 'corrupted',
  ): Promise<SaveFeatureAccessResult> {
    try {
      return await this.accessRepo.manager.transaction(async (manager) => {
        const teacher = await manager.findOne(TeacherEntity, {
          where: { id: teacherId },
        });
        if (!teacher) return { status: 'not_found' as const };

        const repo = manager.getRepository(TeacherFeatureAccessEntity);
        const existing = await repo.findOne({ where: { teacherId } });

        if (!existing) {
          if (expectedVersion !== 0) {
            return { status: 'conflict' as const };
          }
          const now = new Date();
          const created = repo.create({
            teacherId,
            featureKeys,
            featureExpirations: null,
            version: 1,
            updatedBy: adminId,
            updatedAt: now,
          });
          await repo.insert(created);
          return { status: 'saved' as const, row: created };
        }

        if (existing.version !== expectedVersion) {
          return { status: 'conflict' as const };
        }

        const existingKeys = parseExisting(existing.featureKeys);
        const existingExpirations = parseExpirations(
          existing.featureExpirations,
        );
        if (existingKeys === null || existingExpirations === 'corrupted') {
          return { status: 'corrupted' as const };
        }

        // 仅当原记录已无限时试用（已是管理员显式配置）且勾选列表完全一致时视为幂等无变更；
        // 试用期账号即使未改勾选项，管理员保存后也必须清空试用截止时间转为长期显式配置。
        if (
          existingExpirations === null &&
          existingKeys.length === featureKeys.length &&
          existingKeys.every((key, index) => key === featureKeys[index])
        ) {
          return { status: 'unchanged' as const, row: existing };
        }

        const now = new Date();
        const nextVersion = existing.version + 1;
        const result = await repo.update(
          { teacherId, version: expectedVersion },
          {
            featureKeys,
            featureExpirations: null,
            version: nextVersion,
            updatedBy: adminId,
            updatedAt: now,
          },
        );
        if (!result.affected) {
          return { status: 'conflict' as const };
        }
        return {
          status: 'saved' as const,
          row: repo.create({
            teacherId,
            featureKeys,
            featureExpirations: null,
            version: nextVersion,
            updatedBy: adminId,
            updatedAt: now,
          }),
        };
      });
    } catch (error) {
      if (isDuplicatePrimaryKeyError(error)) {
        return { status: 'conflict' };
      }
      throw error;
    }
  }

  /**
   * 仅投影任务统计、座位表、宠物积分所需的只读班级与学生名册。
   * 不触发默认班级初始化、不写库、不返回任务或积分数据。
   */
  async findTeacherClassroomsReadOnly(
    teacherId: string,
  ): Promise<ReadOnlyFeatureClassroom[]> {
    const rows = await this.classrooms.find({
      where: { teacherId },
      relations: { groups: true, students: true },
      order: { createdAt: 'ASC' },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      groups: [...(row.groups ?? [])]
        .filter((group) => group.teacherId === teacherId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((group) => group.name),
      students: [...(row.students ?? [])]
        .filter((student) => student.teacherId === teacherId)
        .sort((a, b) => a.studentNo.localeCompare(b.studentNo))
        .map((student) => ({
          id: student.id,
          name: student.name,
          studentNo: student.studentNo,
          group: student.groupName ?? undefined,
          photo: student.photo ?? null,
        })),
    }));
  }
}
