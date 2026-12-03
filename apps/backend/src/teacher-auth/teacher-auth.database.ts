import { BlockedIpEntity } from './entities/blocked-ip.entity';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { TeacherFeatureAccessEntity } from '../feature-access/entities/teacher-feature-access.entity';
import { buildNewTeacherDefaultAccess } from '../feature-access/feature-access.catalog';
import { TeacherEmailBindCodeEntity } from './entities/teacher-email-bind-code.entity';
import { TeacherPasswordResetCodeEntity } from './entities/teacher-password-reset-code.entity';
import { TeacherSessionEntity } from './entities/teacher-session.entity';
import { TeacherEntity } from './entities/teacher.entity';
import {
  Teacher,
  TeacherEmailBindCode,
  TeacherPasswordResetCode,
  TeacherSession,
} from './teacher-auth.types';

@Injectable()
export class TeacherAuthDatabase {
  constructor(
    @InjectRepository(TeacherEntity)
    private readonly teachers: Repository<TeacherEntity>,
    @InjectRepository(TeacherSessionEntity)
    private readonly sessions: Repository<TeacherSessionEntity>,
    @Optional()
    @InjectRepository(TeacherPasswordResetCodeEntity)
    private readonly resetCodes?: Repository<TeacherPasswordResetCodeEntity>,
    @Optional()
    @InjectRepository(TeacherEmailBindCodeEntity)
    private readonly emailBindCodes?: Repository<TeacherEmailBindCodeEntity>,
  ) {}

  private getResetCodeRepo() {
    return (
      this.resetCodes ??
      this.teachers.manager.getRepository(TeacherPasswordResetCodeEntity)
    );
  }

  private getEmailBindCodeRepo() {
    return (
      this.emailBindCodes ??
      this.teachers.manager.getRepository(TeacherEmailBindCodeEntity)
    );
  }

  /** 每次登录读取封禁表，使管理员解封立即生效。 */
  async isIpBlocked(ip: string) {
    return this.teachers.manager.existsBy(BlockedIpEntity, { ip });
  }

  /** 按用户名查询教师账号。 */
  async findTeacherByUsername(username: string) {
    const teacher = await this.teachers.findOne({ where: { username } });
    return teacher ? this.toTeacher(teacher) : undefined;
  }

  /** 按邮箱（忽略大小写）查询匹配的教师账号列表，兼容历史可能存在多账号共用同一邮箱的场景。 */
  async findTeachersByEmail(email: string): Promise<Teacher[]> {
    const normalized = email.trim().toLowerCase();
    const rows = await this.teachers
      .createQueryBuilder('teacher')
      .where('LOWER(teacher.email) = :email', { email: normalized })
      .orderBy('teacher.createdAt', 'ASC')
      .getMany();
    return rows.map((row) => this.toTeacher(row));
  }

  /** 按教师 ID 查询教师账号。 */
  async findTeacherById(teacherId: string) {
    const teacher = await this.teachers.findOne({ where: { id: teacherId } });
    return teacher ? this.toTeacher(teacher) : undefined;
  }

  /**
   * 在同一事务中保存新教师账号并初始化默认功能权限（9 项基础功能长期有效，学期报告与学科报告限时 14 天试用）。
   * 写入权限记录失败时整体回滚，防止遗留未配置而按老账号兼容放行的新账号。
   */
  async saveTeacher(teacher: Teacher) {
    return this.teachers.manager.transaction(async (manager) => {
      const teachersRepo = manager.getRepository(TeacherEntity);
      const accessRepo = manager.getRepository(TeacherFeatureAccessEntity);
      const createdAt = new Date(teacher.createdAt);
      const entity = teachersRepo.create({
        ...teacher,
        status: teacher.status ?? 'active',
        lockedAt: teacher.lockedAt ? new Date(teacher.lockedAt) : null,
        createdAt,
      });
      const saved = await teachersRepo.save(entity);
      const defaultAccess = buildNewTeacherDefaultAccess(createdAt);
      await accessRepo.insert(
        accessRepo.create({
          teacherId: saved.id,
          featureKeys: defaultAccess.featureKeys,
          featureExpirations: defaultAccess.featureExpirations,
          version: 1,
          updatedBy: null,
          updatedAt: createdAt,
        }),
      );
      return this.toTeacher(saved);
    });
  }

  /** 保存教师会话，数据库只存令牌摘要。 */
  async saveSession(session: TeacherSession) {
    const entity = this.sessions.create({
      id: session.id,
      teacherId: session.teacherId,
      tokenHash: session.token,
      createdAt: new Date(session.createdAt),
      expiresAt: new Date(session.expiresAt),
    });
    await this.sessions.save(entity);
    return session;
  }

  /** 按令牌摘要查询教师会话。 */
  async findSessionByToken(token: string) {
    const session = await this.sessions.findOne({
      where: { tokenHash: token },
    });
    return session ? this.toSession(session) : undefined;
  }

  /** 删除教师会话。 */
  async deleteSession(sessionId: string) {
    const result = await this.sessions.delete(sessionId);
    return Boolean(result.affected);
  }

  /** 保存 6 位找回密码验证码的哈希记录。 */
  async savePasswordResetCode(
    record: TeacherPasswordResetCode,
  ): Promise<TeacherPasswordResetCode> {
    const repo = this.getResetCodeRepo();
    const entity = repo.create({
      id: record.id,
      teacherId: record.teacherId,
      email: record.email,
      codeHash: record.codeHash,
      attempts: record.attempts,
      expiresAt: new Date(record.expiresAt),
      usedAt: record.usedAt ? new Date(record.usedAt) : null,
      createdAt: new Date(record.createdAt),
    });
    await repo.insert(entity);
    return record;
  }

  /** 查询指定教师最新一条验证码记录（用于冷却校验与核验）。 */
  async findLatestResetCodeByTeacher(
    teacherId: string,
  ): Promise<TeacherPasswordResetCode | undefined> {
    const repo = this.getResetCodeRepo();
    const row = await repo.findOne({
      where: { teacherId },
      order: { createdAt: 'DESC' },
    });
    return row ? this.toResetCode(row) : undefined;
  }

  /** 递增验证码错误尝试次数并返回最新次数。 */
  async incrementResetCodeAttempts(codeId: string): Promise<number> {
    const repo = this.getResetCodeRepo();
    await repo.increment({ id: codeId }, 'attempts', 1);
    const updated = await repo.findOne({ where: { id: codeId } });
    return updated?.attempts ?? 0;
  }

  /** 删除指定验证码记录（例如邮件发送失败时清理，避免阻塞 60s 冷却重试）。 */
  async deletePasswordResetCode(codeId: string): Promise<void> {
    await this.getResetCodeRepo().delete({ id: codeId });
  }

  /**
   * 在同一事务内原子消费验证码、更新密码哈希并强制注销该教师全部既有会话。
   * 返回 false 表示验证码已被并发消耗。
   */
  async completePasswordReset(
    teacherId: string,
    codeId: string,
    passwordHash: string,
    passwordSalt: string,
  ): Promise<boolean> {
    return this.teachers.manager.transaction(async (manager) => {
      const now = new Date();
      const consumed = await manager.update(
        TeacherPasswordResetCodeEntity,
        { id: codeId, teacherId, usedAt: IsNull() },
        { usedAt: now },
      );
      if (!consumed.affected) {
        return false;
      }
      await manager.update(
        TeacherEntity,
        { id: teacherId },
        { passwordHash, passwordSalt, updatedAt: now },
      );
      await manager.delete(TeacherSessionEntity, { teacherId });
      return true;
    });
  }

  /** 教师登录后修改自身密码，同步撤销除当前会话外的其他设备会话。 */
  async updateTeacherPassword(
    teacherId: string,
    passwordHash: string,
    passwordSalt: string,
    keepSessionTokenHash?: string,
  ): Promise<void> {
    await this.teachers.manager.transaction(async (manager) => {
      await manager.update(
        TeacherEntity,
        { id: teacherId },
        { passwordHash, passwordSalt, updatedAt: new Date() },
      );
      if (keepSessionTokenHash) {
        await manager.delete(TeacherSessionEntity, {
          teacherId,
          tokenHash: Not(keepSessionTokenHash),
        });
      } else {
        await manager.delete(TeacherSessionEntity, { teacherId });
      }
    });
  }

  /** 保存旧账号绑定邮箱 6 位验证码的哈希记录。 */
  async saveEmailBindCode(
    record: TeacherEmailBindCode,
  ): Promise<TeacherEmailBindCode> {
    const repo = this.getEmailBindCodeRepo();
    const entity = repo.create({
      id: record.id,
      teacherId: record.teacherId,
      email: record.email,
      codeHash: record.codeHash,
      attempts: record.attempts,
      expiresAt: new Date(record.expiresAt),
      usedAt: record.usedAt ? new Date(record.usedAt) : null,
      createdAt: new Date(record.createdAt),
    });
    await repo.insert(entity);
    return record;
  }

  /** 查询指定教师最新一条绑定邮箱验证码记录（用于 60 秒冷却与核验）。 */
  async findLatestEmailBindCodeByTeacher(
    teacherId: string,
  ): Promise<TeacherEmailBindCode | undefined> {
    const repo = this.getEmailBindCodeRepo();
    const row = await repo.findOne({
      where: { teacherId },
      order: { createdAt: 'DESC' },
    });
    return row ? this.toEmailBindCode(row) : undefined;
  }

  /** 递增绑定邮箱验证码错误尝试次数并返回最新次数。 */
  async incrementEmailBindCodeAttempts(codeId: string): Promise<number> {
    const repo = this.getEmailBindCodeRepo();
    await repo.increment({ id: codeId }, 'attempts', 1);
    const updated = await repo.findOne({ where: { id: codeId } });
    return updated?.attempts ?? 0;
  }

  /** 删除绑定邮箱验证码记录（发信失败时清理，避免阻塞冷却重试）。 */
  async deleteEmailBindCode(codeId: string): Promise<void> {
    await this.getEmailBindCodeRepo().delete({ id: codeId });
  }

  /**
   * 在同一事务内复核目标邮箱未被他人占用、原子消费绑定验证码并更新教师邮箱。
   */
  async completeEmailBinding(
    teacherId: string,
    codeId: string,
    email: string,
  ): Promise<'ok' | 'already_used' | 'email_taken'> {
    const normalized = email.trim().toLowerCase();
    return this.teachers.manager.transaction(async (manager) => {
      const conflict = await manager
        .createQueryBuilder(TeacherEntity, 'teacher')
        .where('LOWER(teacher.email) = :email', { email: normalized })
        .andWhere('teacher.id != :teacherId', { teacherId })
        .getOne();
      if (conflict) {
        return 'email_taken';
      }
      const now = new Date();
      const consumed = await manager.update(
        TeacherEmailBindCodeEntity,
        { id: codeId, teacherId, email: normalized, usedAt: IsNull() },
        { usedAt: now },
      );
      if (!consumed.affected) {
        return 'already_used';
      }
      await manager.update(
        TeacherEntity,
        { id: teacherId },
        { email: normalized, updatedAt: now },
      );
      return 'ok';
    });
  }

  /** 将教师实体转换为认证服务内部模型。 */
  private toTeacher(entity: TeacherEntity): Teacher {
    return {
      id: entity.id,
      username: entity.username,
      name: entity.name,
      email: entity.email,
      avatar: entity.avatar,
      passwordHash: entity.passwordHash,
      passwordSalt: entity.passwordSalt,
      status: entity.status ?? 'active',
      lockedAt: entity.lockedAt ? entity.lockedAt.toISOString() : null,
      createdAt: entity.createdAt.toISOString(),
    };
  }

  /** 将会话实体转换为认证服务内部模型。 */
  private toSession(entity: TeacherSessionEntity): TeacherSession {
    return {
      id: entity.id,
      teacherId: entity.teacherId,
      token: entity.tokenHash,
      createdAt: entity.createdAt.toISOString(),
      expiresAt: entity.expiresAt.toISOString(),
    };
  }

  private toResetCode(
    entity: TeacherPasswordResetCodeEntity,
  ): TeacherPasswordResetCode {
    return {
      id: entity.id,
      teacherId: entity.teacherId,
      email: entity.email,
      codeHash: entity.codeHash,
      attempts: entity.attempts,
      expiresAt: entity.expiresAt.toISOString(),
      usedAt: entity.usedAt ? entity.usedAt.toISOString() : null,
      createdAt: entity.createdAt.toISOString(),
    };
  }

  private toEmailBindCode(
    entity: TeacherEmailBindCodeEntity,
  ): TeacherEmailBindCode {
    return {
      id: entity.id,
      teacherId: entity.teacherId,
      email: entity.email,
      codeHash: entity.codeHash,
      attempts: entity.attempts,
      expiresAt: entity.expiresAt.toISOString(),
      usedAt: entity.usedAt ? entity.usedAt.toISOString() : null,
      createdAt: entity.createdAt.toISOString(),
    };
  }
}
