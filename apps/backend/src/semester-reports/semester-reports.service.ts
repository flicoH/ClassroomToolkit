import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
  type MessageEvent,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Observable, Subscription } from 'rxjs';
import { throttleTime } from 'rxjs/operators';
import { ScheduledTasksEventsService } from './scheduled-tasks-events.service';
import { ReportAiTeacherPermissionEntity } from '../admin/entities/report-ai-teacher-permission.entity';
import {
  FEATURE_ACCESS_DENIED_CODE,
  FEATURE_ACCESS_DENIED_MESSAGE,
  TRIAL_EXPIRED_MESSAGE,
  TRIAL_EXPIRED_REASON,
  type FeatureKey,
} from '../feature-access/feature-access.catalog';
import { FeatureAccessService } from '../feature-access/feature-access.service';
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EntityManager, IsNull, Repository } from 'typeorm';
import { TeacherContext } from '../auth/teacher-context';
import { normalizeUploadedFileName } from './uploaded-file-name';
import { readReportShareKey } from './report-share-key';
import { readReportPublicBaseUrl } from './report-public-url';
import { readReportAiConfig } from './report-ai-config';
import {
  detectCourseUnits as detectUnits,
  selectCoursePages,
  extractLearningContents,
  type LearningContent,
} from './course-scope';
import {
  resolveReportGenerationMode,
  learningContentsForReport,
  scoreDetailsForSnapshot,
  positiveScoreItems,
  validateGeneratedReportContent,
  reportVisualsForSnapshot,
  classroomPhotosForSnapshot,
  classroomPhotoCaptionsForSnapshot,
  formatShanghaiDate,
  replaceStageTerm,
} from './report-generation';
import { PetEvaluationRecordEntity } from '../pet-points/entities/pet-evaluation-record.entity';
import {
  parseCourseSelections,
  type CourseSelection,
  parseReportDetails,
  parseStudentFeedback,
  type ReportDetails,
  type StudentFeedback,
} from './report-input';
import { PetStudentEntity } from '../pet-points/entities/pet-student.entity';
import { StudentEntity } from '../students/entities/student.entity';
import { ClassroomEntity } from '../students/entities/classroom.entity';
import { PetStateHistoryEntity } from '../pet-points/entities/pet-state-history.entity';
import { petAppearanceAtReportEnd } from '../pet-points/pet-state-history';
import {
  ReportDocumentEntity,
  ReportEventEntity,
  ReportShareEntity,
  ReportSubjectEntity,
  ReportTermEntity,
  SemesterReportEntity,
} from './semester-report.entity';

import {
  captureReportVersion,
  historyEventDto,
  readReportRevision,
  reportVersionToken,
} from './report-history';

import {
  defaultPerformanceConfig,
  parsePerformanceConfig,
} from './performance-config';

const periods = ['week', 'month', 'term'] as const;

/** 调度器传给报告生成的已解析上下文，执行时间已转换为 Date。 */
type ScheduledReportOptions = {
  /** 调度任务稳定标识，用于关联生成记录。 */
  taskId: string;
  /** 任务展示名称。 */
  name: string;
  /** 班级范围标识，不替代教师归属校验。 */
  classId: string;
  /** 计划执行时刻；请求结构兼容 ISO 文本，内部结构使用 Date。 */
  executeAt: Date;
  /** 调度重复规则，缺省表示单次执行。 */
  repeatType?: 'none' | 'weekly' | 'monthly';
  /** 教师指定的阶段称谓，用于替换报告中的周期文案。 */
  stageCustomName?: string;
  /** 固定本次执行的学生身份映射，避免同名学生串联。 */
  selectedStudents?: Array<{
    requestedId: string;
    studentId: string;
    name: string;
  }>;
};

/** 定时任务持久化输入的兼容结构；可选旧字段须在执行边界再次校验。 */
interface ScheduledTaskPayload {
  /** 调度任务稳定标识，用于关联生成记录。 */
  taskId?: string;
  /** 旧任务记录的兼容 ID，读取时与 taskId 统一。 */
  id?: string;
  /** 任务展示名称。 */
  name?: string;
  /** 班级范围标识，不替代教师归属校验。 */
  classId?: string;
  /** 教师指定的阶段称谓，用于替换报告中的周期文案。 */
  stageCustomName?: string;
  /** 旧客户端阶段称谓，兼容读取后统一到 stageCustomName。 */
  stageTitle?: string;
  /** 计划执行时刻；请求结构兼容 ISO 文本，内部结构使用 Date。 */
  executeAt?: string | Date;
  /** 调度重复规则，缺省表示单次执行。 */
  repeatType?: string;
  /** 固定本次执行的学生身份映射，避免同名学生串联。 */
  selectedStudents?: unknown[];
}

@Injectable()
export class SemesterReportsService {
  constructor(
    @InjectRepository(ReportTermEntity)
    private readonly terms: Repository<ReportTermEntity>,
    @InjectRepository(ReportSubjectEntity)
    private readonly subjects: Repository<ReportSubjectEntity>,
    @InjectRepository(ReportDocumentEntity)
    private readonly documents: Repository<ReportDocumentEntity>,
    @InjectRepository(SemesterReportEntity)
    private readonly reports: Repository<SemesterReportEntity>,
    @InjectRepository(ReportShareEntity)
    private readonly shares: Repository<ReportShareEntity>,
    @InjectRepository(ReportEventEntity)
    private readonly events: Repository<ReportEventEntity>,
    @InjectRepository(PetStudentEntity)
    private readonly students: Repository<PetStudentEntity>,
    @InjectRepository(PetEvaluationRecordEntity)
    private readonly records: Repository<PetEvaluationRecordEntity>,
    private readonly teacher: TeacherContext,
    @InjectRepository(StudentEntity)
    private readonly studentProfiles: Repository<StudentEntity>,
    @Optional()
    private readonly eventsService?: ScheduledTasksEventsService,
    @Optional()
    private readonly featureAccess?: FeatureAccessService,
  ) {}

  /**
   * 为学期报告或学科报告选人提供最小只读学生摘要。
   * 仅投影学生基础信息与宠物展示摘要，不自动同步写库、不返回积分流水或奖励配置。
   */
  async listStudentOptions(teacherId = this.teacher?.teacherId) {
    if (!teacherId) throw new UnauthorizedException('未登录');
    const classroomRepo =
      this.studentProfiles?.manager?.getRepository?.(ClassroomEntity);
    const [classrooms, petRows] = await Promise.all([
      classroomRepo
        ? classroomRepo.find({
            where: { teacherId },
            relations: { students: true },
            order: { createdAt: 'ASC' },
          })
        : Promise.resolve([] as ClassroomEntity[]),
      this.students.find({
        where: { teacherId, rosterActive: true },
        order: { score: 'DESC', studentNo: 'ASC' },
      }),
    ]);

    type ReportStudentOption = {
      id: string;
      name: string;
      studentNo: string;
      classId: string;
      className: string;
      score: number;
      petId: string | null;
      petName: string | null;
      stage: string;
      level: number;
      petHatched: boolean;
      completedPets: number;
    };

    const merged = new Map<string, ReportStudentOption>();
    for (const classroom of classrooms) {
      const sortedStudents = [...(classroom.students ?? [])]
        .filter((stu) => stu.teacherId === teacherId)
        .sort((a, b) => a.studentNo.localeCompare(b.studentNo));
      for (const stu of sortedStudents) {
        merged.set(stu.id, {
          id: stu.id,
          name: stu.name,
          studentNo: stu.studentNo,
          classId: classroom.id,
          className: classroom.name,
          score: 0,
          petId: null,
          petName: null,
          stage: '初始形态',
          level: 1,
          petHatched: false,
          completedPets: 0,
        });
      }
    }

    const seenPetRosterKey = new Set<string>();
    for (const row of petRows) {
      if (row.classId && row.studentNo) {
        const dedupeKey = `${row.classId}:${row.studentNo}`;
        if (seenPetRosterKey.has(dedupeKey)) continue;
        seenPetRosterKey.add(dedupeKey);
      }
      const logicalId =
        row.logicalId ||
        (row.id.startsWith(`${teacherId}:`)
          ? row.id.slice(teacherId.length + 1)
          : row.id);
      let matchedKey = merged.has(logicalId) ? logicalId : undefined;
      if (!matchedKey) {
        for (const [key, item] of merged.entries()) {
          if (
            (row.classId &&
              item.classId === row.classId &&
              row.studentNo &&
              item.studentNo === row.studentNo) ||
            (row.classId &&
              item.classId === row.classId &&
              item.name === row.name) ||
            (row.className &&
              item.className === row.className &&
              item.name === row.name)
          ) {
            matchedKey = key;
            break;
          }
        }
      }

      if (matchedKey) {
        const existing = merged.get(matchedKey)!;
        merged.set(matchedKey, {
          ...existing,
          score: Number(row.score ?? 0),
          petId: row.petId ?? null,
          petName: row.petName ?? null,
          stage: row.stage || '初始形态',
          level: Number(row.level ?? 1),
          petHatched: Boolean(row.petHatched),
          completedPets: Number(row.completedPets ?? 0),
        });
      } else {
        merged.set(logicalId, {
          id: logicalId,
          name: row.name,
          studentNo: row.studentNo ?? '',
          classId: row.classId ?? '',
          className: row.className ?? '',
          score: Number(row.score ?? 0),
          petId: row.petId ?? null,
          petName: row.petName ?? null,
          stage: row.stage || '初始形态',
          level: Number(row.level ?? 1),
          petHatched: Boolean(row.petHatched),
          completedPets: Number(row.completedPets ?? 0),
        });
      }
    }

    return { students: [...merged.values()] };
  }

  /**
   * 采用 Server-Sent Events (SSE) 实时推送当前教师的阶段汇总定时任务队列快照与进度更新。
   * 建立前及每次发送业务数据/心跳前均复核学期报告功能权限；撤权后推送拒绝事件并立即关闭流。
   */
  streamScheduledTasks(teacherId?: string): Observable<MessageEvent> {
    let targetId: string;
    try {
      targetId = teacherId || this.teacher?.teacherId;
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new UnauthorizedException('未登录');
    }
    if (!targetId) {
      throw new UnauthorizedException('未登录');
    }

    return new Observable<MessageEvent>((subscriber) => {
      let closed = false;
      const subscriptions: Subscription[] = [];
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let trialExpiryTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTrialExpiryTimer = () => {
        if (trialExpiryTimer) {
          clearTimeout(trialExpiryTimer);
          trialExpiryTimer = undefined;
        }
      };

      const cleanup = () => {
        closed = true;
        clearTrialExpiryTimer();
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        for (const sub of subscriptions) sub.unsubscribe();
        subscriptions.length = 0;
      };

      const closeWithDenied = (expiredAt?: string) => {
        if (closed) return;
        subscriber.next({
          data: {
            type: 'feature_access_denied',
            code: FEATURE_ACCESS_DENIED_CODE,
            featureKey: 'semester-reports',
            message: expiredAt
              ? TRIAL_EXPIRED_MESSAGE
              : FEATURE_ACCESS_DENIED_MESSAGE,
            ...(expiredAt ? { reason: TRIAL_EXPIRED_REASON, expiredAt } : {}),
          },
        } as MessageEvent);
        cleanup();
        subscriber.complete();
      };

      const ensureFeatureAllowed = async (): Promise<boolean> => {
        if (!this.featureAccess) return true;
        if (typeof this.featureAccess.getTeacherAccess === 'function') {
          try {
            const resolved =
              await this.featureAccess.getTeacherAccess(targetId);
            if (!resolved.allowedFeatureKeys.includes('semester-reports')) {
              const expired = resolved.trials.find(
                (t) =>
                  t.featureKey === 'semester-reports' && t.status === 'expired',
              );
              closeWithDenied(expired?.expiresAt);
              return false;
            }
            const activeTrial = resolved.trials.find(
              (t) =>
                t.featureKey === 'semester-reports' && t.status === 'active',
            );
            clearTrialExpiryTimer();
            if (activeTrial && activeTrial.remainingMs <= 86_400_000) {
              trialExpiryTimer = setTimeout(() => {
                void ensureFeatureAllowed();
              }, activeTrial.remainingMs + 50);
              if (typeof trialExpiryTimer.unref === 'function') {
                trialExpiryTimer.unref();
              }
            }
            return true;
          } catch {
            closeWithDenied();
            return false;
          }
        }
        const allowed = await this.featureAccess.hasFeatureAccess(
          targetId,
          'semester-reports',
        );
        if (!allowed) {
          closeWithDenied();
          return false;
        }
        return true;
      };

      const pushSnapshot = async (
        trigger?: string,
        taskId?: string,
        propagateError = false,
      ) => {
        if (closed) return;
        if (!(await ensureFeatureAllowed())) return;
        try {
          const tasks = await this.listScheduledTasks(targetId);
          if (closed) return;
          if (!(await ensureFeatureAllowed())) return;
          subscriber.next({
            data: trigger
              ? { type: 'tasks_sync', tasks, trigger, taskId }
              : { type: 'tasks_sync', tasks },
          } as MessageEvent);
        } catch (error) {
          if (propagateError && !closed) {
            cleanup();
            subscriber.error(error);
          }
        }
      };

      // 同进程撤权时立即推送拒绝事件并关闭连接，避免等待下次业务事件或心跳。
      if (this.featureAccess) {
        subscriptions.push(
          this.featureAccess
            .onTeacherAccessChanged(targetId)
            .subscribe((event) => {
              if (!event.allowedFeatureKeys.includes('semester-reports')) {
                closeWithDenied();
              } else {
                // 管理员转为显式永久配置后取消原有试用到期定时器
                clearTrialExpiryTimer();
              }
            }),
        );
      }

      if (this.eventsService) {
        subscriptions.push(
          this.eventsService
            .onTeacherEvents(targetId)
            .pipe(
              throttleTime(80, undefined, { leading: true, trailing: true }),
            )
            .subscribe((event) => {
              void pushSnapshot(event.type, event.taskId, true);
            }),
        );
      }

      heartbeatTimer = setInterval(() => {
        void (async () => {
          if (closed) return;
          if (!(await ensureFeatureAllowed())) return;
          subscriber.next({
            data: { type: 'ping', timestamp: Date.now() },
          } as MessageEvent);
        })();
      }, 20000);
      if (typeof heartbeatTimer.unref === 'function') {
        heartbeatTimer.unref();
      }

      // 初始读取失败必须中断流并让客户端感知，不能发送空队列覆盖教师可见列表。
      void pushSnapshot(undefined, undefined, true);

      return cleanup;
    });
  }

  /** 内部队列/生成/上传入口兜底校验功能授权，防止非 HTTP 守卫路径绕过限制。 */
  private async assertReportFeatureAccess(
    featureKey: FeatureKey = 'semester-reports',
    teacherId = this.teacher?.teacherId,
  ): Promise<void> {
    if (!this.featureAccess || !teacherId) return;
    await this.featureAccess.assertFeatureAccess(teacherId, featureKey);
  }

  /** 查询当前教师是否拥有 AI 报告权限。未授权时不能使用 AI 阶段汇总报告。 */
  async hasAiReportPermission(
    teacherId = this.teacher?.teacherId,
  ): Promise<boolean> {
    if (!teacherId) return false;
    try {
      return await this.reports.manager.existsBy(
        ReportAiTeacherPermissionEntity,
        { teacherId },
      );
    } catch {
      return false;
    }
  }

  async assertAiReportPermission(
    teacherId = this.teacher?.teacherId,
  ): Promise<void> {
    const allowed = await this.hasAiReportPermission(teacherId);
    if (!allowed) {
      throw new ForbiddenException({
        code: 'AI_REPORT_PERMISSION_DENIED',
        message: '您暂无 AI 汇总报告使用权限，请联系管理员开启授权',
      });
    }
  }

  async aiReportPermission() {
    return {
      hasPermission: await this.hasAiReportPermission(),
    };
  }

  async listTerms() {
    return this.terms.find({
      where: { teacherId: this.teacher.teacherId, enabled: true },
      order: { startDate: 'DESC' },
    });
  }
  async listSubjects(query?: { termId?: string }) {
    const termId = typeof query?.termId === 'string' ? query.termId.trim() : '';
    const where = termId
      ? [
          { teacherId: this.teacher.teacherId, enabled: true, termId },
          {
            teacherId: this.teacher.teacherId,
            enabled: true,
            termId: IsNull(),
          },
        ]
      : { teacherId: this.teacher.teacherId, enabled: true };
    const subjects = await this.subjects.find({
      where,
      order: { name: 'ASC' },
    });
    return subjects.map((subject) => ({
      ...subject,
      performanceConfig:
        subject.performanceConfig ?? defaultPerformanceConfig(),
    }));
  }

  /** 教师归属参与更新条件；重复停用不删除历史学期记录。 */
  async deleteTerm(id: string) {
    // 只停用学期，保留报告、分享和课程资料的关联。
    const result = await this.terms.update(
      { id, teacherId: this.teacher.teacherId },
      { enabled: false },
    );
    if (!result.affected) throw new NotFoundException('学期不存在');
    return { deleted: true };
  }

  async createTerm(input: Record<string, string>) {
    if (
      !input.name?.trim() ||
      !this.validDate(input.startDate) ||
      !this.validDate(input.endDate) ||
      input.endDate <= input.startDate
    )
      throw new BadRequestException('请填写有效的学期名称和起止日期');
    return this.terms.save(
      this.terms.create({
        id: randomUUID(),
        teacherId: this.teacher.teacherId,
        name: input.name.trim().slice(0, 100),
        enabled: true,
        startDate: input.startDate,
        endDate: input.endDate,
      }),
    );
  }

  async createSubject(input: Record<string, string>) {
    if (!input.name?.trim()) throw new BadRequestException('请填写学科名称');
    const termId = typeof input.termId === 'string' ? input.termId.trim() : '';
    if (!termId && this.terms && typeof this.terms.count === 'function') {
      const hasTerms = await this.terms.count({
        where: { teacherId: this.teacher.teacherId, enabled: true },
      });
      if (hasTerms > 0) {
        throw new BadRequestException('请选择所属学期');
      }
    } else if (termId) {
      await this.requireTerm(termId);
    }
    return this.subjects.save(
      this.subjects.create({
        id: randomUUID(),
        teacherId: this.teacher.teacherId,
        termId: termId || null,
        name: input.name.trim().slice(0, 100),
        enabled: true,
        performanceConfig: defaultPerformanceConfig(),
      }),
    );
  }

  /** 使用独立学科仓库，避免停用学科报告工作台中的同名学科。 */
  async deleteSubject(id: string) {
    // 仅停用本工作台学科，已有报告和资料继续保留关联。
    const result = await this.subjects.update(
      { id, teacherId: this.teacher.teacherId },
      { enabled: false },
    );
    if (!result.affected) throw new NotFoundException('学科不存在');
    return { deleted: true };
  }

  async updateSubjectPerformance(id: string, input: Record<string, unknown>) {
    const subject = await this.requireSubject(id);
    const performanceConfig = parsePerformanceConfig(input.performanceConfig);
    // 只更新仍启用的学科，避免并发保存配置时重新启用已删除的学科。
    const result = await this.subjects.update(
      { id, teacherId: this.teacher.teacherId, enabled: true },
      { performanceConfig },
    );
    if (!result.affected) throw new NotFoundException('学科不存在');
    return { ...subject, performanceConfig };
  }

  async listDocuments() {
    const docs = await this.documents.find({
      where: { teacherId: this.teacher.teacherId },
      order: { createdAt: 'DESC' },
    });
    return docs
      .filter((doc) => doc.status !== 'deleted')
      .map((doc) => this.publicDocument(doc));
  }

  async uploadDocument(
    file:
      | { originalname: string; mimetype: string; buffer: Buffer; size: number }
      | undefined,
    input: Record<string, string>,
    options: { skipSubjectValidation?: boolean; featureKey?: FeatureKey } = {},
  ) {
    await this.assertReportFeatureAccess(
      options.featureKey ?? 'semester-reports',
    );
    if (
      !file ||
      file.size < 8 ||
      file.size > 30 * 1024 * 1024 ||
      file.buffer.subarray(0, 5).toString() !== '%PDF-'
    )
      throw new BadRequestException('请上传有效的 PDF 文件（最大 30MB）');
    if (!input.termId || !input.subjectId)
      throw new BadRequestException('请先选择学期和学科');
    await this.requireTerm(input.termId);
    if (!options.skipSubjectValidation) {
      await this.requireSubject(input.subjectId);
    }
    const teacherId = this.teacher.teacherId;
    const hash = createHash('sha256').update(file.buffer).digest('hex');
    const existing = await this.documents.findOne({
      where: {
        teacherId,
        termId: input.termId,
        subjectId: input.subjectId,
        classId: input.classId || '*',
        fileHash: hash,
        status: 'ready',
      },
    });
    if (existing) return { ...this.publicDocument(existing), reused: true };
    const id = randomUUID();
    const directory =
      process.env.SEMESTER_REPORT_STORAGE_DIR ||
      join(process.cwd(), 'data', 'semester-reports');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const storagePath = join(directory, `${id}.pdf`);
    await writeFile(storagePath, file.buffer, { mode: 0o600, flag: 'wx' });
    const row = await this.documents.save(
      this.documents.create({
        id,
        teacherId,
        termId: input.termId,
        subjectId: input.subjectId,
        classId: input.classId || '*',
        fileName: normalizeUploadedFileName(file.originalname),
        fileHash: hash,
        storagePath,
        contentText: null,
        sourcePages: null,
        status: 'queued',
        errorMessage: null,
        confirmedUnits: null,
      }),
    );
    await this.log('document-uploaded', {
      documentId: id,
      details: { size: file.size },
    });
    return this.publicDocument(row);
  }

  async retryDocument(id: string, options: { featureKey?: FeatureKey } = {}) {
    await this.assertReportFeatureAccess(
      options.featureKey ?? 'semester-reports',
    );
    const row = await this.findDocument(id);
    if (!row.storagePath) throw new BadRequestException('课程文件已不可用');
    row.status = 'queued';
    row.errorMessage = null;
    await this.documents.save(row);
    await this.log('document-retried', { documentId: id });
    return this.publicDocument(row);
  }

  async confirmDocument(id: string, units?: string[]) {
    const row = await this.findDocument(id);
    if (!row.contentText || !row.contentText.trim())
      throw new BadRequestException('解析文本为空，无法确认');
    if (units)
      row.confirmedUnits = units
        .map((x) => x.trim().slice(0, 160))
        .filter(Boolean)
        .slice(0, 100);
    else row.confirmedUnits ??= detectUnits(row.contentText);
    row.status = 'ready';
    row.errorMessage = null;
    await this.documents.save(row);
    await this.log('document-confirmed', {
      documentId: id,
      details: { units: row.confirmedUnits?.length ?? 0 },
    });
    return this.publicDocument(row);
  }

  async deleteDocument(id: string) {
    const row = await this.findDocument(id);
    const storagePath = row.storagePath;
    row.status = 'deleted';
    row.fileName = 'deleted.pdf';
    row.fileHash = '';
    row.contentText = null;
    row.sourcePages = null;
    await this.documents.save(row);
    if (storagePath) {
      try {
        await unlink(storagePath);
        row.storagePath = null;
        await this.documents.save(row);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          row.storagePath = null;
          await this.documents.save(row);
        }
      }
    }
    await this.log('document-deleted', { documentId: id });
    return { deleted: true };
  }

  async preview(
    input: Record<string, unknown>,
    options: { skipSubjectValidation?: boolean } = {},
  ) {
    const { period, start, end, termId, subjectId, studentIds } =
      this.validateRequest(input);
    const term = await this.requireTerm(termId);
    if (subjectId !== '*' && !options.skipSubjectValidation)
      await this.requireSubject(subjectId);
    if (
      start < shanghaiMidnight(term.startDate) ||
      end > new Date(shanghaiMidnight(term.endDate).getTime() + 86400000)
    )
      throw new BadRequestException('报告周期必须在学期日期范围内');
    const { documents: docs } = await this.selectedCourses(
      input,
      termId,
      subjectId,
      period,
      undefined,
      options,
    );
    const students = await this.findStudents(studentIds);
    const summaries = await Promise.all(
      students.map((student) => this.scoreSummary(student, start, end)),
    );
    const petPreviews = await Promise.all(
      students.map(async (student, index) => ({
        ...(await this.petForPeriod(student, end)),
        studentId: studentIds[index],
      })),
    );
    return {
      period,
      start,
      end,
      scoreScope: 'overall',
      petPreviews,
      scoreSummaries: summaries.map((summary, index) => ({
        ...summary,
        // Return the submitted ID because pet student storage IDs may carry a teacher prefix.
        studentId: studentIds[index],
        studentName: students[index]!.name,
      })),
      documents: docs.map((d) => ({
        id: d.id,
        fileName: d.fileName,
        units: d.confirmedUnits ?? [],
      })),
      warning: '积分为综合课堂表现记录，不能据此判断该学科知识掌握程度。',
    };
  }

  async previewCourseScope(
    input: Record<string, unknown>,
    options: {
      allowDisabledSubject?: boolean;
      /** 仅由已校验归属的历史草稿调用方启用，新建流程保持禁用。 */
      allowDisabledTerm?: boolean;
      skipSubjectValidation?: boolean;
    } = {},
  ) {
    const period = input.period as (typeof periods)[number];
    if (!periods.includes(period))
      throw new BadRequestException('请选择报告周期');
    const termId = String((input.termId ?? '') as string);
    const subjectId =
      input.reportVersion === 'v2'
        ? '*'
        : String((input.subjectId ?? '') as string);
    await this.requireTerm(termId, options.allowDisabledTerm);
    if (input.reportVersion !== 'v2' && !options.skipSubjectValidation)
      await this.requireSubject(subjectId, options.allowDisabledSubject);
    const courses = await this.selectedCourses(
      input,
      termId,
      subjectId,
      period,
      undefined,
      options,
    );
    const { selected, learningContents, courseScope: scope } = courses;
    return {
      courseScope: scope,
      learningContents: learningContents.slice(0, 500),
      totalLearningContents: learningContents.length,
      totalPages: selected.reduce(
        (sum, document) => sum + document.pages.length,
        0,
      ),
      documents: selected
        .filter((document) => document.pages.length)
        .map((document) => ({
          id: document.id,
          fileName: document.fileName,
          pages: document.pages.map((page) => page.page),
        })),
    };
  }

  /** 校验当前教师的学期、学科和学生后排队生成；课程来源与评价引用保存到快照供审核和追溯。
   * 照片参数仅由内部重新生成传入，公开请求不能通过正文伪造头像。 */
  async generate(
    input: Record<string, unknown>,
    classroomPhoto?: string | null,
    classroomPhotos?: Array<string | null>,
    classroomPhotoCaptions?: string[],
    studentPhoto?: string | null,
    scheduled?: ScheduledReportOptions,
  ) {
    const teacherId = this.teacher?.teacherId;
    await this.assertReportFeatureAccess('semester-reports', teacherId);
    const rawPeriod = input.period as (typeof periods)[number] | undefined;
    const isWeeklyReport = rawPeriod === 'week';
    const isScheduledSemester =
      Boolean(scheduled) &&
      (input.periodPreset === 'current-term' ||
        input.isSemesterReport === true);
    const isStageReport =
      (Boolean(scheduled) && !isScheduledSemester) ||
      input.period === 'stage' ||
      input.reportKind === 'stage' ||
      input.isStageReport === true;
    const isSemesterReport =
      isScheduledSemester ||
      (!isWeeklyReport &&
        !isStageReport &&
        (rawPeriod === 'term' ||
          input.isSemesterReport === true ||
          input.periodPreset === 'current-term'));
    if (
      !isWeeklyReport &&
      (isStageReport ||
        input.generationMode === 'ai' ||
        (isSemesterReport && input.generationMode === 'ai'))
    ) {
      await this.assertAiReportPermission(teacherId);
    }
    const { period, start, end, termId, subjectId, studentIds } =
      this.validateRequest(input, Boolean(scheduled) || isStageReport);
    const term = await this.requireTerm(termId);
    const subject =
      subjectId === '*'
        ? { name: '全部课程' }
        : await this.requireSubject(subjectId);
    if (
      !scheduled &&
      (start < shanghaiMidnight(term.startDate) ||
        end > new Date(shanghaiMidnight(term.endDate).getTime() + 86400000))
    )
      throw new BadRequestException('报告周期必须在学期日期范围内');
    const {
      documents,
      selected: selectedCourseDocuments,
      learningContents,
      courseScope,
      selections,
      subjectName,
      reportSubjects: courseSubjects,
    } = await this.selectedCourses(input, termId, subjectId, period);
    subject.name = subjectName || subject.name;
    if (!selections && period !== 'term' && courseScope.length < 2)
      throw new BadRequestException(
        '周报和月报请填写本周期已授课章节或教学范围',
      );
    if (!selections && !documents.length)
      throw new BadRequestException('请先上传并确认所选学科的课程 PDF');
    if (documents.length > 20)
      throw new BadRequestException('单次最多使用 20 份课程 PDF');
    if (
      !selections &&
      !selectedCourseDocuments.some((document) => document.pages.length)
    )
      throw new BadRequestException(
        '所填授课范围未匹配到课程 PDF 页面，请检查章节名称',
      );
    const totalCourseChars = selectedCourseDocuments.reduce(
      (sum, d) =>
        sum +
        d.pages.reduce((pageTotal, page) => pageTotal + page.text.length, 0),
      0,
    );
    if (learningContents.length > 500)
      throw new BadRequestException(
        '学习内容超过 500 项，请缩小授课范围后生成',
      );
    if (totalCourseChars > 120000)
      throw new BadRequestException(
        '课程资料内容较多，请按章节拆分 PDF 后再生成，避免漏读课程内容',
      );
    let generationMode: 'template' | 'ai';
    const managedAiConfig = await readReportAiConfig(this.reports.manager);
    if (isWeeklyReport) {
      // 手动填写的周报不需要调用 AI 生成，强制走模版生成
      generationMode = 'template';
    } else {
      try {
        generationMode = resolveReportGenerationMode(
          input.generationMode ??
            (isStageReport && managedAiConfig ? 'ai' : undefined),
          Boolean(managedAiConfig),
        );
      } catch (error) {
        throw new BadRequestException(
          error instanceof Error ? error.message : '报告生成方式无效',
        );
      }
    }
    const students = await this.findStudents(studentIds);
    const stageCustomName = String(
      (scheduled?.stageCustomName ?? input.stageCustomName ?? '') as string,
    )
      .trim()
      .slice(0, 50);
    const stageStudentProfiles = isStageReport
      ? await Promise.all(
          students.map((student, index) =>
            this.stageStudentProfile(studentIds[index]!, student),
          ),
        )
      : students.map(() => null);
    const scheduledTask = scheduled
      ? {
          ...scheduled,
          selectedStudents: students.map((student, index) => ({
            requestedId: studentIds[index]!,
            studentId: student.id,
            name: stageStudentProfiles[index]?.name ?? student.name,
          })),
        }
      : undefined;
    let reportDetails: ReportDetails | undefined;
    let feedback: Map<string, StudentFeedback>;
    try {
      reportDetails = parseReportDetails(input.reportDetails, start, end);
      feedback = parseStudentFeedback(
        input.studentFeedback,
        studentIds,
        learningContents.map((item) => item.id),
        selections?.map((item) => item.subjectId) ?? [],
      );
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : '报告输入无效',
      );
    }
    const keyword = String((input.keywords ?? '') as string)
      .trim()
      .slice(0, 1000);
    const observation = String((input.teacherObservation ?? '') as string)
      .trim()
      .slice(0, 3000);
    const isV2 = input.reportVersion === 'v2';
    const studentCourses = students.map((student) =>
      selectedCourseDocuments.filter((selected) => {
        const original = documents.find(
          (document) => document.id === selected.id,
        )!;
        return (
          !isV2 ||
          original.classId === '*' ||
          original.classId === student.classId
        );
      }),
    );
    if (
      isV2 &&
      studentCourses.some((courses) =>
        selections!.some(
          (selection) =>
            selection.manualContent === undefined &&
            !courses.some(
              (course) =>
                course.pages.length &&
                documents.find((document) => document.id === course.id)
                  ?.subjectId === selection.subjectId,
            ),
        ),
      )
    )
      throw new BadRequestException('部分学生所在班级没有可用的已确认课程资料');
    const created: SemesterReportEntity[] = [];
    for (const [index, student] of students.entries()) {
      const stageProfile = stageStudentProfiles[index];
      const reportStudentName = stageProfile?.name ?? student.name;
      // 评价按客户端提交的 ID 取值，再换成教师隔离后的存储 ID，避免批量生成时把评价配给其他学生。
      const submittedFeedback = feedback.get(studentIds[index]!);
      const teacherInput = submittedFeedback
        ? { ...submittedFeedback, studentId: student.id }
        : undefined;
      const scores = await this.scoreSummary(student, start, end);
      const stageGrowthAssessmentSources = isStageReport
        ? await this.stageGrowthAssessmentSources(student, start, end, 'stage')
        : isSemesterReport
          ? await this.stageGrowthAssessmentSources(student, start, end, 'term')
          : undefined;
      const snapshot = {
        reportVersion: isV2 ? 'v2' : 'v1',
        ...(isStageReport
          ? {
              reportKind: 'stage',
              stageCustomName,
              stageTitle: stageCustomName,
            }
          : isSemesterReport
            ? {
                reportKind: 'term',
                stageCustomName: stageCustomName || '',
                stageTitle: stageCustomName || '',
              }
            : {}),
        ...(scheduledTask
          ? {
              scheduledTask: {
                id: scheduledTask.taskId,
                name: scheduledTask.name,
                classId: scheduledTask.classId,
                executeAt: scheduledTask.executeAt.toISOString(),
                repeatType: scheduledTask.repeatType || 'none',
                stageCustomName: scheduledTask.stageCustomName || '',
                stageTitle: scheduledTask.stageCustomName || '',
                selectedStudents: scheduledTask.selectedStudents,
              },
            }
          : {}),
        ...(isV2
          ? {
              studentPhoto:
                studentPhoto === undefined
                  ? (stageProfile?.photo ??
                    (await this.photoForStudent(student)))
                  : studentPhoto,
            }
          : {}),
        courseSelections: selections,
        reportSubjects: courseSubjects,
        classroomPhoto: classroomPhoto ?? null,
        ...(classroomPhotos ? { classroomPhotos } : {}),
        ...(classroomPhotoCaptions ? { classroomPhotoCaptions } : {}),
        ...(await this.petForPeriod(student, end)),
        generationMode,
        learningContents: isV2
          ? learningContents.filter((item) =>
              item.sourceRefs.every(
                (ref) =>
                  ref.startsWith('teacher-course:') ||
                  studentCourses[index]!.some((course) =>
                    ref.startsWith(`course:${course.id}:`),
                  ),
              ),
            )
          : learningContents,
        reportDetails,
        teacherInput,
        ...(stageGrowthAssessmentSources
          ? { stageGrowthAssessmentSources }
          : {}),
        student: {
          id: student.id,
          name: reportStudentName,
          className: student.className,
        },
        subjectName: subject.name,
        scoreScope: 'overall',
        scoreSummary: scores,
        courseDocuments: studentCourses[index]!.map((d) => ({
          id: d.id,
          fileName: d.fileName,
          subjectId: documents.find((document) => document.id === d.id)
            ?.subjectId,
          units: d.units,
          pages: d.pages.map((page) => ({
            page: page.page,
            text: page.text,
          })),
        })),
        allowedReferences: [
          ...(selections ?? [])
            .filter((selection) => selection.manualContent)
            .map((selection) => `teacher-course:${selection.subjectId}`),
          ...studentCourses[index]!.flatMap((d) =>
            d.pages.map((page) => `course:${d.id}:p${page.page}`),
          ),
          ...scores.records.map((record) => `score:${record.id}`),
          ...(observation ? ['teacher-observation'] : []),
          ...(teacherInput ? ['teacher-input'] : []),
          ...(isStageReport || isSemesterReport ? ['stage-summary'] : []),
        ],
        courseScope,
        scoreNotice: '综合课堂表现记录，不代表该学科知识掌握程度。',
        generatedAt: new Date().toISOString(),
      };
      const report = await this.reports.save(
        this.reports.create({
          id: randomUUID(),
          teacherId,
          termId,
          subjectId,
          studentId: student.id,
          studentName: reportStudentName,
          className: student.className,
          periodType: period,
          periodStart: start,
          periodEnd: end,
          scoreScope: 'overall',
          snapshot,
          content: null,
          status: scheduled ? 'scheduled' : 'queued',
          keywords: keyword || null,
          teacherObservation: observation || null,
          courseScope: courseScope || null,
          errorMessage: null,
          publishedAt: null,
        }),
      );
      await this.log(scheduled ? 'report-scheduled' : 'report-queued', {
        reportId: report.id,
        details: {
          period,
          subject: subject.name,
          sourceCount: documents.length,
          generationMode,
          hasTeacherInput: Boolean(teacherInput),
        },
      });
      created.push(report);
    }
    return {
      reports: created.map((r) => this.reportDto(r)),
      scoreScope: 'overall',
    };
  }

  /**
   * 定时任务在教师会话内完成权限校验并冻结生成快照；到点后仅由后台 Worker
   * 将 scheduled 状态推进到 queued，因此退出登录不会丢失任务。
   */
  async createScheduledTask(input: Record<string, unknown>) {
    await this.assertReportFeatureAccess('semester-reports');
    await this.assertAiReportPermission();
    const executeAt = new Date(String((input.executeAt ?? '') as string));
    if (
      Number.isNaN(executeAt.getTime()) ||
      executeAt.getTime() < Date.now() + 5000 ||
      executeAt.getTime() > Date.now() + 400 * 86400000
    )
      throw new BadRequestException(
        '云端执行时间必须晚于当前时间且不超过 400 天',
      );
    const name = String((input.name ?? '') as string)
      .trim()
      .slice(0, 100);
    if (!name) throw new BadRequestException('请填写定时任务名称');
    const taskId = randomUUID();
    const classId = String((input.classId ?? 'all') as string).slice(0, 64);
    const rawRepeat = String((input.repeatType ?? 'none') as string);
    const repeatType = (
      ['none', 'weekly', 'monthly'].includes(rawRepeat) ? rawRepeat : 'none'
    ) as 'none' | 'weekly' | 'monthly';
    const periodPreset = String((input.periodPreset ?? '') as string);
    const isSemesterReport =
      periodPreset === 'current-term' || input.isSemesterReport === true;
    const stageCustomName = String(
      (input.stageCustomName ?? input.stageTitle ?? '') as string,
    )
      .trim()
      .slice(0, 50);
    const result = await this.generate(
      {
        ...input,
        reportVersion: 'v2',
        period: 'term',
        start: input.startDate,
        end: input.endDate,
        periodPreset,
        isSemesterReport,
        generationMode: input.generationMode ?? 'ai',
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { taskId, name, classId, executeAt, repeatType, stageCustomName },
    );
    const reports = result.reports;
    const requestedStudentIds = Array.isArray(input.studentIds)
      ? input.studentIds.filter((id): id is string => typeof id === 'string')
      : [];
    this.eventsService?.emitTasksChanged(
      this.teacher?.teacherId,
      'tasks_changed',
      { taskId },
    );
    return {
      id: taskId,
      name,
      classId,
      className:
        new Set(reports.map((report) => report.className)).size === 1
          ? reports[0]?.className
          : '跨班挑选',
      studentIds: requestedStudentIds,
      studentNames: reports.map((report) => report.studentName).join('、'),
      startDate: String(input.startDate),
      endDate: String(input.endDate),
      executeAt: executeAt.toISOString(),
      repeatType,
      stageCustomName,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
  }

  async listScheduledTasks(teacherId?: string) {
    let targetTeacherId: string;
    try {
      targetTeacherId = teacherId || this.teacher?.teacherId;
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new UnauthorizedException('未登录');
    }
    if (!targetTeacherId) {
      throw new UnauthorizedException('未登录');
    }

    const rows = await this.reports
      .createQueryBuilder('report')
      .select('report.id', 'id')
      .addSelect('report.status', 'status')
      .addSelect('report.studentId', 'studentId')
      .addSelect('report.studentName', 'studentName')
      .addSelect('report.className', 'className')
      .addSelect('report.periodStart', 'periodStart')
      .addSelect('report.periodEnd', 'periodEnd')
      .addSelect('report.createdAt', 'createdAt')
      .addSelect(
        "JSON_EXTRACT(report.snapshot, '$.scheduledTask')",
        'scheduledTask',
      )
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(report.snapshot, '$.stageCustomName'))",
        'snapshotStageCustomName',
      )
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(report.snapshot, '$.stageTitle'))",
        'snapshotStageTitle',
      )
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(report.snapshot, '$.scheduledTask.stageCustomName'))",
        'taskStageCustomName',
      )
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(report.snapshot, '$.scheduledTask.stageTitle'))",
        'taskStageTitle',
      )
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(report.content, '$.stageCustomName'))",
        'contentStageCustomName',
      )
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(report.content, '$.stageTitle'))",
        'contentStageTitle',
      )
      .where('report.teacherId = :teacherId', {
        teacherId: targetTeacherId,
      })
      // scheduledTask is the persisted queue identity. Older production rows
      // may predate reportKind, so filtering by that derived marker hides
      // valid tasks after an application upgrade.
      .andWhere("JSON_EXTRACT(report.snapshot, '$.scheduledTask') IS NOT NULL")
      .andWhere('report.status != :deleted', { deleted: 'deleted' })
      .getRawMany<{
        id: string;
        status: string;
        studentId: string;
        studentName: string;
        className: string;
        periodStart: Date | string;
        periodEnd: Date | string;
        createdAt: Date | string;
        scheduledTask: string | ScheduledReportOptions;
        snapshotStageCustomName?: string;
        snapshotStageTitle?: string;
        taskStageCustomName?: string;
        taskStageTitle?: string;
        contentStageCustomName?: string;
        contentStageTitle?: string;
      }>();
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      let task: ScheduledTaskPayload | null = null;
      if (typeof row.scheduledTask === 'string') {
        try {
          task = JSON.parse(row.scheduledTask) as ScheduledTaskPayload;
        } catch {
          continue;
        }
      } else if (row.scheduledTask && typeof row.scheduledTask === 'object') {
        task = row.scheduledTask as ScheduledTaskPayload;
      }
      if (!task || typeof task !== 'object') continue;
      if (!task.taskId && !task.id) continue;
      const id = String(task.taskId ?? task.id);
      groups.set(id, [...(groups.get(id) ?? []), row]);
    }
    return [...groups.entries()]
      .map(([id, taskRows]) => {
        if (!taskRows || taskRows.length === 0) return null;
        const rawTask = taskRows[0]!.scheduledTask;
        let task: ScheduledTaskPayload = {};
        if (typeof rawTask === 'string') {
          try {
            task = JSON.parse(rawTask) as ScheduledTaskPayload;
          } catch {
            task = {};
          }
        } else if (rawTask && typeof rawTask === 'object') {
          task = rawTask as ScheduledTaskPayload;
        }
        task = task && typeof task === 'object' ? task : {};
        const statuses = new Set(taskRows.map((row) => row.status));
        const status = statuses.has('scheduled')
          ? 'pending'
          : statuses.has('queued') || statuses.has('generating')
            ? 'running'
            : statuses.has('failed')
              ? 'failed'
              : 'completed';
        const selectedStudents = Array.isArray(task.selectedStudents)
          ? task.selectedStudents.flatMap((student) => {
              if (typeof student === 'string') {
                return [{ requestedId: student, name: '' }];
              }
              if (!student || typeof student !== 'object') return [];
              const value = student as {
                requestedId?: unknown;
                studentId?: unknown;
                name?: unknown;
              };
              const requestedId =
                typeof value.requestedId === 'string'
                  ? value.requestedId
                  : typeof value.studentId === 'string'
                    ? value.studentId
                    : '';
              if (!requestedId) return [];
              return [
                {
                  requestedId,
                  name: typeof value.name === 'string' ? value.name : '',
                },
              ];
            })
          : [];
        const totalCount = taskRows.length;
        const completedCount = taskRows.filter((row) =>
          ['draft', 'published'].includes(row.status),
        ).length;
        const failedCount = taskRows.filter(
          (row) => row.status === 'failed',
        ).length;
        const processingCount = taskRows.filter((row) =>
          ['queued', 'generating'].includes(row.status),
        ).length;

        let stageCustomName = task.stageCustomName || task.stageTitle || '';

        if (!stageCustomName) {
          const clean = (val?: string) =>
            val && val !== 'null' && val !== 'undefined' ? val.trim() : '';
          for (const r of taskRows) {
            const candidate =
              clean(r.taskStageCustomName) ||
              clean(r.snapshotStageCustomName) ||
              clean(r.taskStageTitle) ||
              clean(r.snapshotStageTitle) ||
              clean(r.contentStageCustomName) ||
              clean(r.contentStageTitle);
            if (candidate) {
              stageCustomName = candidate;
              break;
            }
          }
        }

        const rawEnd = taskRows[0]?.periodEnd;
        const endDateObj = parseDatabaseDate(rawEnd);
        const endDate =
          endDateObj && !Number.isNaN(endDateObj.getTime())
            ? formatShanghaiDate(new Date(endDateObj.getTime() - 1))
            : formatShanghaiDate(taskRows[0]?.periodStart ?? new Date());

        const rawStart = taskRows[0]?.periodStart;
        const startDateObj = parseDatabaseDate(rawStart);
        const startDate = startDateObj ? formatShanghaiDate(startDateObj) : '';

        return {
          id,
          name: task.name || '阶段汇总任务',
          classId: task.classId || '',
          className:
            new Set(taskRows.map((row) => row.className)).size === 1
              ? taskRows[0]!.className
              : '跨班挑选',
          studentIds: selectedStudents.length
            ? selectedStudents.map((student) => student.requestedId)
            : taskRows.map((row) => row.studentId),
          studentNames: selectedStudents.length
            ? selectedStudents.map((student) => student.name).join('、')
            : taskRows.map((row) => row.studentName).join('、'),
          startDate,
          endDate,
          executeAt: task.executeAt
            ? String(task.executeAt)
            : new Date().toISOString(),
          repeatType: task.repeatType || 'none',
          stageCustomName,
          status,
          totalCount,
          completedCount,
          generatedCount: completedCount,
          processingCount,
          failedCount,
          progressPercent: totalCount
            ? Math.round(((completedCount + failedCount) / totalCount) * 100)
            : 0,
          createdAt: taskRows[0]?.createdAt ?? new Date(),
        };
      })
      .filter((t): t is NonNullable<typeof t> => t !== null)
      .sort(
        (left, right) =>
          parseDatabaseTimestamp(right.createdAt) -
          parseDatabaseTimestamp(left.createdAt),
      );
  }

  async executeScheduledTask(id: string) {
    await this.assertReportFeatureAccess('semester-reports');
    await this.assertAiReportPermission();
    const result = await this.reports
      .createQueryBuilder()
      .update(SemesterReportEntity)
      .set({ status: 'queued', errorMessage: null })
      .where('teacher_id = :teacherId', { teacherId: this.teacher.teacherId })
      .andWhere('status IN (:...statuses)', {
        statuses: ['scheduled', 'failed'],
      })
      .andWhere(
        "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.scheduledTask.id')), JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.scheduledTask.taskId'))) = :id",
        { id },
      )
      .execute();
    if (!result.affected) throw new NotFoundException('未找到待执行的定时任务');
    this.eventsService?.emitTasksChanged(
      this.teacher?.teacherId,
      'task_progress',
      { taskId: id },
    );
    return { id, status: 'running' };
  }

  async deleteScheduledTask(id: string) {
    const result = await this.reports
      .createQueryBuilder()
      .update(SemesterReportEntity)
      .set({ status: 'deleted' })
      .where('teacher_id = :teacherId', { teacherId: this.teacher.teacherId })
      .andWhere('status = :status', { status: 'scheduled' })
      .andWhere(
        "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.scheduledTask.id')), JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.scheduledTask.taskId'))) = :id",
        { id },
      )
      .execute();
    if (!result.affected) throw new NotFoundException('未找到可取消的定时任务');
    this.eventsService?.emitTasksChanged(
      this.teacher?.teacherId,
      'tasks_changed',
      { taskId: id },
    );
    return { id, deleted: true };
  }

  async listReports(filters: Record<string, unknown> = {}) {
    const read = (key: string) => {
      const value = filters[key] ?? '';
      if (typeof value !== 'string')
        throw new BadRequestException('报告筛选条件无效');
      return value.trim();
    };
    const q = read('q');
    const status = read('status');
    const period = read('period');
    const version = read('version');
    const startDate = read('startDate');
    const endDate = read('endDate');
    const pageInput = read('page') || '1';
    const page = Number(pageInput);
    if (
      q.length > 100 ||
      (status &&
        !['queued', 'generating', 'failed', 'draft', 'published'].includes(
          status,
        )) ||
      (period && !periods.includes(period as (typeof periods)[number])) ||
      (version && !['v1', 'v2'].includes(version)) ||
      !/^\d+$/.test(pageInput) ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 1000000
    )
      throw new BadRequestException('报告筛选条件无效');
    if (
      (startDate && !this.validDate(startDate)) ||
      (endDate && !this.validDate(endDate))
    )
      throw new BadRequestException('筛选日期无效，请使用 YYYY-MM-DD 格式');
    if (startDate && endDate && startDate > endDate)
      throw new BadRequestException('筛选开始日期不能晚于结束日期');
    // Sort IDs separately: MySQL can defer JSON projections until after filesort,
    // carrying the original 5MB photo snapshot and exhausting sort_buffer_size.
    const query = this.reports
      .createQueryBuilder('report')
      .select(['report.id'])
      .where('report.teacherId = :teacherId', {
        teacherId: this.teacher.teacherId,
      })
      .andWhere('report.status != :deleted', { deleted: 'deleted' });
    query.andWhere('report.status != :scheduled', { scheduled: 'scheduled' });
    // 在教师范围内先检索再分页，保证历史报告也可查到；LIKE 通配符按老师输入的原文搜索。
    if (q)
      query.andWhere(
        `(report.studentName LIKE :search ESCAPE '!' OR report.className LIKE :search ESCAPE '!' OR JSON_UNQUOTE(JSON_EXTRACT(report.snapshot, '$.subjectName')) LIKE :search ESCAPE '!')`,
        { search: `%${q.replace(/[!_%]/g, '!$&')}%` },
      );
    if (status) query.andWhere('report.status = :status', { status });
    if (period) query.andWhere('report.periodType = :period', { period });
    // 报告为半开区间；按上海自然日查找有交集的报告，结束日期包含当天。
    if (startDate)
      query.andWhere('report.periodEnd > :startDate', {
        startDate: parsePeriodBound(startDate, false),
      });
    if (endDate)
      query.andWhere('report.periodStart < :endDate', {
        endDate: parsePeriodBound(endDate, true),
      });
    if (version)
      query.andWhere(
        "COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(report.snapshot, '$.reportVersion')), 'null'), 'v1') = :version",
        { version },
      );
    let ordered: Array<{ id: string }>;
    if (q || version) {
      // JSON 即使用于 WHERE，MySQL 也可能把整份照片快照带入 filesort。
      // LIMIT 阻止派生表被合并，先物化轻量 ID/时间，再在外层排序和分页。
      const matching = query
        .select('report.id', 'id')
        .addSelect('report.createdAt', 'created_at')
        .limit(Number.MAX_SAFE_INTEGER);
      ordered = await this.reports.manager
        .createQueryBuilder()
        .select('matched_reports.id', 'id')
        .from(`(${matching.getQuery()})`, 'matched_reports')
        .setParameters(matching.getParameters())
        .orderBy('matched_reports.created_at', 'DESC')
        .addOrderBy('matched_reports.id', 'DESC')
        .offset((page - 1) * 200)
        .limit(200)
        .getRawMany<{ id: string }>();
    } else {
      ordered = await query
        .orderBy('report.createdAt', 'DESC')
        .addOrderBy('report.id', 'DESC')
        .skip((page - 1) * 200)
        .take(200)
        .getMany();
    }
    if (!ordered.length) return [];
    const ids = ordered.map((row) => row.id);
    const { entities, raw } = await this.reports
      .createQueryBuilder('report')
      .select([
        'report.id',
        'report.termId',
        'report.subjectId',
        'report.studentId',
        'report.studentName',
        'report.className',
        'report.periodType',
        'report.periodStart',
        'report.periodEnd',
        'report.scoreScope',
        'report.status',
        'report.keywords',
        'report.teacherObservation',
        'report.courseScope',
        'report.errorMessage',
        'report.createdAt',
        'report.updatedAt',
        'report.publishedAt',
      ])
      .addSelect(
        `JSON_OBJECT(
          'reportVersion', JSON_EXTRACT(report.snapshot, '$.reportVersion'),
          'subjectName', JSON_EXTRACT(report.snapshot, '$.subjectName'),
          'courseSelections', JSON_EXTRACT(report.snapshot, '$.courseSelections'),
          'generationMode', JSON_EXTRACT(report.snapshot, '$.generationMode'),
          'reportKind', JSON_EXTRACT(report.snapshot, '$.reportKind'),
          'stageCustomName', JSON_EXTRACT(report.snapshot, '$.stageCustomName'),
          'scheduledTask', JSON_EXTRACT(report.snapshot, '$.scheduledTask'),
          'courseSubjectIds', JSON_EXTRACT(report.snapshot, '$.courseDocuments[*].subjectId')
        )`,
        'summary_snapshot',
      )
      .where('report.teacherId = :teacherId', {
        teacherId: this.teacher.teacherId,
      })
      .andWhere('report.status != :deleted', { deleted: 'deleted' })
      .andWhere('report.id IN (:...ids)', { ids })
      .getRawAndEntities<{
        summary_snapshot: Record<string, unknown> | string | null;
      }>();
    const summaries = await Promise.all(
      entities.map(async (r, index) => {
        // MySQL driver versions return JSON projections as either text or objects.
        const value = raw[index]!.summary_snapshot;
        const metadata = ((typeof value === 'string'
          ? JSON.parse(value)
          : value) ?? {}) as Record<string, unknown>;
        const scheduledTask =
          typeof metadata.scheduledTask === 'string'
            ? (JSON.parse(metadata.scheduledTask) as unknown)
            : metadata.scheduledTask;
        const stageCustomName =
          (scheduledTask as { stageCustomName?: string } | undefined)
            ?.stageCustomName ||
          metadata.stageCustomName ||
          undefined;
        const summary = this.reportDto({
          ...r,
          snapshot: {
            ...metadata,
            scheduledTask,
            stageCustomName,
            courseDocuments: (
              (metadata.courseSubjectIds ?? []) as string[]
            ).map((subjectId: string) => ({ subjectId })),
          },
          content: null,
        });
        return { ...summary, share: await this.activeShare(r.id) };
      }),
    );
    const positions = new Map(ids.map((id, index) => [id, index]));
    return summaries.sort(
      (a, b) => positions.get(a.id)! - positions.get(b.id)!,
    );
  }

  async getReport(id: string) {
    return this.currentReportDto(await this.findReport(id));
  }

  async getEvents(id: string) {
    await this.findReport(id);
    // Listing must not load every version's PDFs and photo bytes into memory.
    const events = await this.events.find({
      select: ['id', 'action', 'createdAt'],
      where: { teacherId: this.teacher.teacherId, reportId: id },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    return events.map((event) => {
      const { id, action, label, createdAt } = historyEventDto(event, false);
      return { id, action, label, createdAt };
    });
  }

  async getEvent(id: string, eventId: string) {
    const row = await this.findReport(id);
    const event = await this.events.findOne({
      where: { id: eventId, reportId: id, teacherId: this.teacher.teacherId },
    });
    if (!event) throw new NotFoundException('流程记录不存在');
    return {
      ...historyEventDto(event),
      currentVersion: reportVersionToken(row),
    };
  }

  /** Restore only saved report state under the same lock as publishing. Sharing
   * state is never replayed; the restore itself keeps a version for undo. */
  async restoreEvent(
    id: string,
    eventId: string,
    input: { side?: unknown; expectedVersion?: unknown },
  ) {
    return this.withReportLock(id, async (row, manager) => {
      if (row.status !== 'draft' && row.status !== 'published')
        throw new BadRequestException('只有草稿或已发布报告可以恢复为草稿');
      if (input?.side !== 'before' && input?.side !== 'after')
        throw new BadRequestException('恢复目标无效');
      const event = await manager.getRepository(ReportEventEntity).findOne({
        where: {
          id: eventId,
          reportId: id,
          teacherId: this.teacher.teacherId,
        },
      });
      if (!event) throw new NotFoundException('流程记录不存在');
      const revision = readReportRevision(event.details);
      const target = revision?.[input.side];
      if (!target?.content)
        throw new BadRequestException('该记录未保存可恢复的历史版本');
      if (input.expectedVersion !== reportVersionToken(row))
        throw new ConflictException('报告已发生变化，请重新查看记录后恢复');
      const before = captureReportVersion(row);
      const snapshot = structuredClone(target.snapshot);
      const content = {
        ...structuredClone(target.content),
        ...reportVisualsForSnapshot(snapshot),
      };
      this.validateContent(content, snapshot);
      // Withdraw links in the same transaction so no public token exposes the
      // historical draft; any restore/audit failure also rolls back withdrawal.
      await this.reopenDraft(row, manager);
      row.status = 'draft';
      row.publishedAt = null;
      row.snapshot = snapshot;
      row.content = content;
      row.courseScope = target.courseScope;
      await manager.getRepository(SemesterReportEntity).save(row);
      await this.log(
        'report-restored',
        {
          reportId: id,
          details: {
            restoredEventId: eventId,
            restoredSide: input.side,
            revision: { schema: 1, before, after: captureReportVersion(row) },
          },
        },
        manager,
      );
      return this.currentReportDto(row);
    });
  }

  async editDraft(id: string, content: Record<string, unknown>) {
    return this.withReportLock(id, async (row, manager) => {
      const before = captureReportVersion(row);
      if (row.status !== 'draft')
        throw new BadRequestException('只有草稿可以编辑');
      const captions = content.classroomPhotoCaptions;
      let classroomPhotoCaptions = classroomPhotoCaptionsForSnapshot(
        row.snapshot ?? {},
      );
      if (captions !== undefined) {
        if (
          !Array.isArray(captions) ||
          captions.length !== 2 ||
          captions.some((caption) => typeof caption !== 'string')
        )
          throw new BadRequestException('照片说明必须为两个位置的文字');
        classroomPhotoCaptions = captions.map((caption) =>
          (caption as string).trim(),
        );
        const photos = classroomPhotosForSnapshot(row.snapshot ?? {});
        for (const [index, caption] of classroomPhotoCaptions.entries()) {
          // Count Unicode code points so one emoji counts as one character, like a Chinese character.
          if (Array.from(caption).length > 10)
            throw new BadRequestException('每张照片说明最多 10 个字');
          if (caption && !photos[index])
            throw new BadRequestException('该位置没有照片，不能保存说明');
        }
      }
      const stageCustomName =
        (typeof content.stageCustomName === 'string' &&
          content.stageCustomName.trim()) ||
        (typeof content.stageTitle === 'string' && content.stageTitle.trim()) ||
        (
          row.snapshot?.scheduledTask as
            | { stageCustomName?: string }
            | undefined
        )?.stageCustomName ||
        (row.snapshot as { stageCustomName?: string } | undefined)
          ?.stageCustomName ||
        '';
      const reviewedSnapshot: Record<string, unknown> = {
        ...row.snapshot,
        classroomPhotoCaptions,
        allowedReferences: [
          ...new Set([
            ...((row.snapshot?.allowedReferences as string[]) ?? []),
            'teacher-review',
          ]),
        ],
        teacherReviewedAt: new Date().toISOString(),
        ...(stageCustomName ? { stageCustomName } : {}),
      };
      content = {
        ...content,
        ...reportVisualsForSnapshot(reviewedSnapshot),
        ...(stageCustomName
          ? { stageCustomName, stageTitle: stageCustomName }
          : {}),
        // v2 clients may submit live counts from a newer read; only server data is trusted.
        ...(row.snapshot?.reportVersion === 'v2'
          ? {
              scoreDetails: scoreDetailsForSnapshot(reviewedSnapshot),
              ...(Array.isArray(content.areasToImprove)
                ? {
                    areasToImprove: (
                      content.areasToImprove as Array<Record<string, unknown>>
                    ).filter(
                      (entry) =>
                        typeof entry?.text === 'string' && entry.text.trim(),
                    ),
                  }
                : {}),
            }
          : {}),
      };
      if (stageCustomName) {
        content = replaceStageTerm(content, stageCustomName);
      }
      this.validateContent(content, reviewedSnapshot);
      row.snapshot = reviewedSnapshot;
      row.content = content;
      await manager.getRepository(SemesterReportEntity).save(row);
      await this.log(
        'draft-edited',
        {
          reportId: id,
          details: {
            revision: { schema: 1, before, after: captureReportVersion(row) },
          },
        },
        manager,
      );
      return this.currentReportDto(row);
    });
  }

  /** Append confirmed courses under the report lock without regenerating teacher edits. */
  async addDraftSubjects(id: string, input: unknown) {
    return this.withReportLock(id, async (row, manager) => {
      const before = captureReportVersion(row);
      if (
        row.status !== 'draft' ||
        row.snapshot?.reportVersion !== 'v2' ||
        !row.content
      )
        throw new BadRequestException('只有 v2 草稿可以添加学科');
      await this.requireTerm(row.termId, true);
      let additions: CourseSelection[];
      try {
        additions = parseCourseSelections(input, row.periodType);
      } catch (error) {
        throw new BadRequestException(
          error instanceof Error ? error.message : '课程选择无效',
        );
      }
      const existing = this.reportCourseSelections(row);
      if (
        additions.some((item) =>
          existing.some((old) => old.subjectId === item.subjectId),
        )
      )
        throw new BadRequestException('该学科已添加到报告');
      if (existing.length + additions.length > 20)
        throw new BadRequestException('最多选择 20 门学科');
      const [student] = await this.findStudents([row.studentId]);
      const courses = await this.selectedCourses(
        { reportVersion: 'v2', courseSelections: additions },
        row.termId,
        '*',
        row.periodType,
        student!.classId ?? '*',
      );
      const oldDocuments = (row.snapshot.courseDocuments ?? []) as Array<{
        id: string;
        fileName: string;
        subjectId?: string;
        pages: Array<{ page: number; text: string }>;
      }>;
      const documents = [
        ...oldDocuments,
        ...courses.selected.map((doc) => ({
          ...doc,
          subjectId: courses.documents.find((source) => source.id === doc.id)!
            .subjectId,
        })),
      ];
      if (documents.length > 20)
        throw new BadRequestException('单次最多使用 20 份课程 PDF');
      if (
        documents.reduce(
          (total, doc) =>
            total +
            doc.pages.reduce((chars, page) => chars + page.text.length, 0),
          0,
        ) > 120000
      )
        throw new BadRequestException('课程资料内容较多，请缩小授课范围');
      const learningContents = [
        ...((row.content.learningContents as ReturnType<
          typeof learningContentsForReport
        >) ?? learningContentsForReport(row)),
        ...courses.learningContents.map((item) => ({
          ...item,
          mastery: 'unassessed' as const,
        })),
      ];
      if (learningContents.length > 500)
        throw new BadRequestException('学习内容超过 500 项，请缩小授课范围');
      const snapshot = {
        ...row.snapshot,
        courseSelections: [...existing, ...additions],
        reportSubjects: [
          ...(reportVisualsForSnapshot(row.snapshot).reportSubjects ?? []),
          ...courses.reportSubjects,
        ],
        subjectName: [
          String((row.snapshot.subjectName ?? '') as string),
          courses.subjectName,
        ]
          .filter(Boolean)
          .join('、'),
        courseDocuments: documents,
        learningContents: learningContents.map((item) => {
          const snapshotItem: LearningContent & { mastery?: string } = {
            ...item,
          };
          delete snapshotItem.mastery;
          return snapshotItem;
        }),
        allowedReferences: [
          ...new Set([
            ...((row.snapshot.allowedReferences ?? []) as string[]),
            ...additions
              .filter((selection) => selection.manualContent)
              .map((selection) => `teacher-course:${selection.subjectId}`),
            ...courses.selected.flatMap((doc) =>
              doc.pages.map((page) => `course:${doc.id}:p${page.page}`),
            ),
            'teacher-review',
          ]),
        ],
      };
      const content = {
        ...row.content,
        learningContents,
        ...reportVisualsForSnapshot(snapshot),
      };
      this.validateContent(content, snapshot);
      row.snapshot = snapshot;
      row.content = content;
      row.courseScope = [row.courseScope, courses.courseScope]
        .filter(Boolean)
        .join('；');
      await manager.getRepository(SemesterReportEntity).save(row);
      await this.log(
        'draft-subjects-added',
        {
          reportId: id,
          details: {
            subjectIds: additions.map((item) => item.subjectId),
            revision: { schema: 1, before, after: captureReportVersion(row) },
          },
        },
        manager,
      );
      return this.currentReportDto(row);
    });
  }

  /** Remove sources by document identity, not display names, so similarly named
   * subjects cannot lose each other's evaluations. The report lock serializes publishing. */
  async removeDraftSubject(id: string, subjectId: string) {
    return this.withReportLock(id, async (row, manager) => {
      const before = captureReportVersion(row);
      if (
        row.status !== 'draft' ||
        row.snapshot?.reportVersion !== 'v2' ||
        !row.content
      )
        throw new BadRequestException('只有 v2 草稿可以删除学科');
      const existing = this.reportCourseSelections(row);
      if (!existing.some((item) => item.subjectId === subjectId))
        throw new BadRequestException('报告未包含该学科');
      const selections = existing.filter(
        (item) => item.subjectId !== subjectId,
      );
      if (!selections.length)
        throw new BadRequestException('报告至少保留一门学科');
      const documents = (row.snapshot.courseDocuments ?? []) as Array<{
        id: string;
        fileName: string;
        subjectId?: string;
        pages: Array<{ page: number; text: string }>;
      }>;
      const removedDocuments = new Set(
        documents
          .filter((doc) => doc.subjectId === subjectId)
          .map((doc) => doc.id),
      );
      const isRemovedReference = (ref: string) => {
        const match = /^course:(.+):p\d+$/.exec(ref);
        return (
          ref === `teacher-course:${subjectId}` ||
          Boolean(match && removedDocuments.has(match[1]!))
        );
      };
      const removedReferences = (
        (row.snapshot.allowedReferences ?? []) as string[]
      ).filter(isRemovedReference);
      // A mixed-source suggestion still refers to the removed course; discard the
      // whole entry instead of preserving a claim with incomplete evidence.
      const keepEntry = (entry: { sourceRefs: string[] }) =>
        !entry.sourceRefs.some(isRemovedReference);
      const learningContents = (
        (row.content.learningContents as ReturnType<
          typeof learningContentsForReport
        >) ?? learningContentsForReport(row)
      ).filter(keepEntry);
      const names = await Promise.all(
        selections.map(
          async (item) => (await this.requireSubject(item.subjectId)).name,
        ),
      );
      const courseScope = selections
        .map(
          (item, index) =>
            `${names[index]}：${item.manualContent !== undefined ? item.manualContent || '教学内容待补充' : item.courseScope || '本学期全部内容'}`,
        )
        .join('；');
      const originalGoals = (row.snapshot.learningContents ??
        row.content.learningContents ??
        learningContentsForReport(row)) as LearningContent[];
      const teacherInput = row.snapshot.teacherInput as
        | StudentFeedback
        | undefined;
      const removedGoalIds = new Set(
        originalGoals.filter((item) => !keepEntry(item)).map((item) => item.id),
      );
      const snapshot = {
        ...row.snapshot,
        courseSelections: selections,
        reportSubjects: selections.map((selection, index) => ({
          subjectId: selection.subjectId,
          name: names[index]!,
        })),
        subjectName: names.join('、'),
        courseScope,
        courseDocuments: documents.filter(
          (doc) => !removedDocuments.has(doc.id),
        ),
        learningContents: originalGoals.filter(keepEntry),
        allowedReferences: (
          (row.snapshot.allowedReferences ?? []) as string[]
        ).filter((ref) => !isRemovedReference(ref)),
        ...(teacherInput
          ? {
              teacherInput: {
                ...teacherInput,
                classroomPerformance: (
                  teacherInput.classroomPerformance ?? []
                ).filter((item) => item.subjectId !== subjectId),
                learningMastery: Object.fromEntries(
                  Object.entries(teacherInput.learningMastery ?? {}).filter(
                    ([goalId]) => !removedGoalIds.has(goalId),
                  ),
                ),
              },
            }
          : {}),
      };
      const content: Record<string, unknown> = {
        ...row.content,
        learningContents,
        ...reportVisualsForSnapshot(snapshot),
      };
      for (const key of [
        'strengths',
        'areasToImprove',
        'homeSuggestions',
        'classroomPerformance',
      ]) {
        if (Array.isArray(content[key]))
          content[key] = (
            content[key] as Array<{ sourceRefs: string[] }>
          ).filter(
            (item) =>
              keepEntry(item) &&
              (key !== 'classroomPerformance' ||
                (item as { subjectId?: string }).subjectId !== subjectId),
          );
      }
      this.validateContent(content, snapshot);
      row.snapshot = snapshot;
      row.content = content;
      row.courseScope = courseScope;
      await manager.getRepository(SemesterReportEntity).save(row);
      await this.log(
        'draft-subject-removed',
        {
          reportId: id,
          details: {
            subjectId,
            revision: { schema: 1, before, after: captureReportVersion(row) },
          },
        },
        manager,
      );
      // The browser uses these references to clean unsaved edits without replacing other prose.
      return { report: await this.currentReportDto(row), removedReferences };
    });
  }

  private reportCourseSelections(row: SemesterReportEntity): CourseSelection[] {
    return (
      (row.snapshot?.courseSelections as CourseSelection[] | undefined) ??
      [
        ...new Set(
          (
            (row.snapshot?.courseDocuments ?? []) as Array<{
              subjectId?: string;
            }>
          )
            .map((doc) => doc.subjectId)
            .filter((id): id is string => Boolean(id)),
        ),
      ].map((subjectId) => ({ subjectId, courseScope: '' }))
    );
  }

  async setClassroomPhoto(
    id: string,
    file?: { buffer: Buffer; size: number; mimetype: string },
    slot: unknown = 0,
  ) {
    return this.withReportLock(id, async (row, manager) => {
      const before = captureReportVersion(row);
      if (row.status !== 'draft')
        throw new BadRequestException('只有草稿可以修改课堂照片');
      if (![0, 1, '0', '1'].includes(slot as string | number))
        throw new BadRequestException('课堂照片位置必须为 0 或 1');
      let classroomPhoto: string | null = null;
      if (file) {
        const png = file.buffer
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const jpeg =
          file.buffer[0] === 255 &&
          file.buffer[1] === 216 &&
          file.buffer[2] === 255;
        if (
          file.size < 12 ||
          file.size > 2 * 1024 * 1024 ||
          file.size !== file.buffer.length ||
          !(
            (png && file.mimetype === 'image/png') ||
            (jpeg && file.mimetype === 'image/jpeg')
          )
        )
          throw new BadRequestException(
            '请上传 JPG 或 PNG 课堂照片（每张最大 2MB）',
          );
        classroomPhoto = `data:${png ? 'image/png' : 'image/jpeg'};base64,${file.buffer.toString('base64')}`;
      }
      const classroomPhotos = classroomPhotosForSnapshot(row.snapshot ?? {});
      classroomPhotos[Number(slot)] = classroomPhoto;
      const classroomPhotoCaptions = classroomPhotoCaptionsForSnapshot(
        row.snapshot ?? {},
      );
      if (!file) classroomPhotoCaptions[Number(slot)] = '';
      row.snapshot = {
        ...row.snapshot,
        classroomPhotos,
        classroomPhotoCaptions,
        classroomPhoto: classroomPhotos[0] ?? null,
      };
      row.content = {
        ...row.content,
        classroomPhoto: classroomPhotos[0] ?? null,
        classroomPhotos,
        classroomPhotoCaptions,
      };
      await manager.getRepository(SemesterReportEntity).save(row);
      await this.log(
        file ? 'classroom-photo-uploaded' : 'classroom-photo-removed',
        {
          reportId: id,
          details: {
            revision: { schema: 1, before, after: captureReportVersion(row) },
          },
        },
        manager,
      );
      return this.currentReportDto(row);
    });
  }

  async publish(id: string) {
    return this.withReportLock(id, async (row, manager) => {
      if (row.status === 'published' && row.content) {
        return {
          report: this.reportDto(row),
          ...(await this.createShareForReport(row, manager)),
        };
      }
      if (row.status !== 'draft' || !row.content)
        throw new BadRequestException('仅可发布已生成并校验的草稿');
      this.key();
      readReportPublicBaseUrl();
      if (row.snapshot?.reportVersion === 'v2') {
        row.snapshot = {
          ...row.snapshot,
          reportScoreSummary: await this.currentReportScoreSummary(
            row,
            manager,
          ),
        };
      }
      if (row.snapshot?.reportVersion === 'v2') {
        row.content = {
          ...row.content,
          scoreDetails: scoreDetailsForSnapshot(row.snapshot),
        };
      }
      this.validateContent(row.content, row.snapshot ?? {});
      row.status = 'published';
      row.publishedAt = new Date();
      await manager.getRepository(SemesterReportEntity).save(row);
      const share = await this.createShareForReport(row, manager);
      await this.log('report-published', { reportId: id }, manager);
      return { report: this.reportDto(row), ...share };
    });
  }

  /** 按旧报告的范围与教师输入创建新报告；头像和课堂照片沿用旧快照，不随学生资料更新。 */
  async regenerate(id: string) {
    await this.assertReportFeatureAccess('semester-reports');
    const old = await this.findReport(id);
    const input = {
      period: old.periodType,
      start: old.periodStart.toISOString(),
      end: old.periodEnd.toISOString(),
      termId: old.termId,
      subjectId: old.subjectId,
      reportVersion: old.snapshot?.reportVersion,
      generationMode: old.snapshot?.generationMode,
      ...(old.snapshot?.reportKind === 'stage'
        ? {
            reportKind: 'stage',
            stageCustomName:
              old.snapshot.stageCustomName ?? old.snapshot.stageTitle,
          }
        : {}),
      courseSelections: old.snapshot?.courseSelections,
      studentIds: [old.studentId],
      reportDetails: old.snapshot?.reportDetails,
      studentFeedback: old.snapshot?.teacherInput
        ? [old.snapshot.teacherInput]
        : undefined,
      keywords: old.keywords,
      teacherObservation: old.teacherObservation,
      courseScope: old.courseScope,
    };
    if (old.snapshot?.reportVersion === 'v2' && !input.courseSelections) {
      const saved = old.snapshot.courseDocuments as
        | Array<{ id: string }>
        | undefined;
      const documents = await this.findUsableDocuments(old.termId, '*', '*');
      input.courseSelections = [
        ...new Set(
          documents
            .filter((document) =>
              saved?.some((source) => source.id === document.id),
            )
            .map((document) => document.subjectId),
        ),
      ].map((subjectId) => ({ subjectId, courseScope: old.courseScope ?? '' }));
    }
    const photos = classroomPhotosForSnapshot(old.snapshot ?? {});
    // 显式无头像和旧报告未记录头像均保持为空，不能在重新生成时意外带入当前学生照片。
    return this.generate(
      input,
      photos[0],
      photos,
      classroomPhotoCaptionsForSnapshot(old.snapshot ?? {}),
      typeof old.snapshot?.studentPhoto === 'string'
        ? old.snapshot.studentPhoto
        : null,
    );
  }

  async createShare(id: string) {
    return this.withReportLock(id, (report, manager) =>
      this.createShareForReport(report, manager),
    );
  }

  private async createShareForReport(
    report: SemesterReportEntity,
    manager: EntityManager,
  ) {
    const id = report.id;
    const shares = manager.getRepository(ReportShareEntity);
    if (report.status !== 'published')
      throw new BadRequestException('请先发布报告');
    this.key();
    readReportPublicBaseUrl();
    const existing = await shares.findOne({
      where: {
        teacherId: this.teacher.teacherId,
        reportId: id,
        revokedAt: IsNull(),
      },
    });
    const existingToken = existing
      ? this.decrypt(existing.tokenCiphertext)
      : null;
    if (
      existing &&
      existingToken &&
      (!existing.expiresAt || existing.expiresAt > new Date())
    ) {
      return {
        url: this.shareUrl(existingToken),
        shareId: existing.id,
        expiresAt: existing.expiresAt,
      };
    }
    if (existing) {
      // 既有分享若已过期或因密钥轮转无法解密，将其作废并重新生成当前密钥加密的新链接
      existing.revokedAt = new Date();
      await shares.save(existing);
    }
    const token = randomBytes(32).toString('base64url');
    const share = await shares.save(
      shares.create({
        id: randomUUID(),
        teacherId: this.teacher.teacherId,
        reportId: id,
        tokenHash: this.tokenHash(token),
        tokenCiphertext: this.encrypt(token),
        expiresAt: null,
        revokedAt: null,
      }),
    );
    await this.log('share-created', { reportId: id }, manager);
    return {
      url: this.shareUrl(token),
      shareId: share.id,
      expiresAt: share.expiresAt,
    };
  }

  async revokeShare(id: string, shareId: string) {
    return this.withReportLock(id, async (report, manager) => {
      const share = await manager.getRepository(ReportShareEntity).findOne({
        where: { id: shareId, reportId: id, teacherId: this.teacher.teacherId },
      });
      if (!share) throw new NotFoundException('分享链接不存在');
      // A delayed retry for an old link must not withdraw a newer publication.
      if (share.revokedAt) return { revoked: true, status: report.status };
      await this.reopenDraft(report, manager);
      return { revoked: true, status: report.status };
    });
  }

  /** Also handles historical published reports whose links were already revoked. */
  async unpublish(id: string) {
    return this.withReportLock(id, async (report, manager) => {
      if (report.status !== 'published' && report.status !== 'draft')
        throw new BadRequestException('仅可重新编辑已发布报告或草稿');
      if (report.status === 'published')
        await this.reopenDraft(report, manager);
      return { status: report.status };
    });
  }

  private async reopenDraft(
    report: SemesterReportEntity,
    manager: EntityManager,
  ) {
    // Revoke every link for this report so an older token cannot expose later edits.
    await manager.getRepository(ReportShareEntity).update(
      {
        reportId: report.id,
        teacherId: this.teacher.teacherId,
        revokedAt: IsNull(),
      },
      { revokedAt: new Date(), tokenCiphertext: '' },
    );
    await this.log('share-revoked', { reportId: report.id }, manager);
    if (report.status === 'published') {
      report.status = 'draft';
      report.publishedAt = null;
      await manager.getRepository(SemesterReportEntity).save(report);
      await this.log('report-unpublished', { reportId: report.id }, manager);
    }
  }

  async deleteReport(id: string) {
    const row = await this.findReport(id);
    row.status = 'deleted';
    row.content = null;
    row.snapshot = null;
    row.studentId = `deleted:${row.id}`;
    row.studentName = '已删除';
    row.className = '';
    row.keywords = null;
    row.teacherObservation = null;
    row.courseScope = null;
    await this.reports.save(row);
    await this.shares.update(
      { teacherId: this.teacher.teacherId, reportId: id },
      { revokedAt: new Date(), tokenCiphertext: '' },
    );
    await this.log('report-deleted', { reportId: id });
    return { deleted: true };
  }

  async publicReport(token: string) {
    if (!/^[A-Za-z0-9_-]{40,50}$/.test(token))
      throw new NotFoundException('报告链接无效或已失效');
    const share = await this.shares.findOne({
      where: { tokenHash: this.tokenHash(token), revokedAt: IsNull() },
    });
    if (!share || (share.expiresAt && share.expiresAt <= new Date()))
      throw new NotFoundException('报告链接无效或已失效');
    const report = await this.reports.findOne({
      where: {
        id: share.reportId,
        teacherId: share.teacherId,
        status: 'published',
      },
    });
    if (!report?.content) throw new NotFoundException('报告链接无效或已失效');
    const subject = await this.subjects.findOne({
      where: { id: report.subjectId, teacherId: report.teacherId },
    });
    const term = await this.terms.findOne({
      where: { id: report.termId, teacherId: report.teacherId },
    });
    const snapshot = (report.snapshot ?? {}) as {
      courseDocuments?: Array<{
        id: string;
        fileName: string;
        pages: Array<{ page: number }>;
      }>;
      scoreSummary?: {
        records?: Array<{ id: string; label: string; delta: number }>;
      };
    };
    const sourceLabels: Record<string, string> = {};
    for (const doc of snapshot.courseDocuments ?? [])
      for (const page of doc.pages ?? [])
        sourceLabels[`course:${doc.id}:p${page.page}`] =
          `${doc.fileName} 第 ${page.page} 页`;
    for (const subject of reportVisualsForSnapshot(report.snapshot ?? {})
      .reportSubjects ?? [])
      sourceLabels[`teacher-course:${subject.subjectId}`] =
        `${subject.name}：教师填写的教学内容`;
    for (const record of snapshot.scoreSummary?.records ?? [])
      sourceLabels[`score:${record.id}`] =
        `课堂评价：${record.label}${record.delta > 0 ? ` +${record.delta}` : ` ${record.delta}`}`;
    if (report.teacherObservation)
      sourceLabels['teacher-observation'] = '教师观察';
    /** 公开正文仅将已确认引用映射为可读标签，未知引用不补造证据。 */
    type ReferencedEntry = { sourceRefs: string[] };
    const content = structuredClone(report.content) as Record<
      string,
      unknown
    > & {
      strengths?: ReferencedEntry[];
      areasToImprove?: ReferencedEntry[];
      homeSuggestions?: ReferencedEntry[];
      learningContents?: ReferencedEntry[];
      classroomPerformance?: ReferencedEntry[];
    };
    content.learningContents ??= learningContentsForReport(report);
    Object.assign(content, reportVisualsForSnapshot(report.snapshot ?? {}));
    content.scoreDetails = scoreDetailsForSnapshot(report.snapshot ?? {});
    sourceLabels['teacher-review'] = '教师核对与评价';
    sourceLabels['teacher-input'] = '教师填写的学习评价';
    for (const key of [
      'strengths',
      'areasToImprove',
      'homeSuggestions',
      'learningContents',
      'classroomPerformance',
    ] as const)
      for (const item of content[key] ?? [])
        item.sourceRefs = item.sourceRefs
          .map((ref: string) => sourceLabels[ref])
          .filter((label): label is string => label !== undefined);
    const isStage = report.snapshot?.reportKind === 'stage';
    const stageCustomName =
      (
        report.snapshot?.scheduledTask as
          | { stageCustomName?: string }
          | undefined
      )?.stageCustomName ||
      (report.snapshot as { stageCustomName?: string } | undefined)
        ?.stageCustomName ||
      (report.content as { stageCustomName?: string } | undefined)
        ?.stageCustomName ||
      (report.content as { stageTitle?: string } | undefined)?.stageTitle ||
      undefined;

    if (stageCustomName) {
      content.stageCustomName = stageCustomName;
      content.stageTitle = stageCustomName;
    }
    const finalContent = stageCustomName
      ? replaceStageTerm(content, stageCustomName)
      : content;

    return {
      studentName: report.studentName,
      className: report.className,
      subject:
        report.snapshot?.reportVersion === 'v2'
          ? String((report.snapshot.subjectName ?? '全部课程') as string)
          : (subject?.name ?? ''),
      term: term?.name ?? '',
      period: isStage ? 'stage' : report.periodType,
      isStageReport: isStage,
      stageCustomName: stageCustomName || undefined,
      start: report.periodStart,
      end: report.periodEnd,
      content: finalContent,
      publishedAt: report.publishedAt,
      generationMode: report.snapshot?.generationMode ?? null,
      courseScope: report.courseScope,
    };
  }

  async retryReport(id: string) {
    await this.assertReportFeatureAccess('semester-reports');
    const row = await this.findReport(id);
    if (row.status !== 'failed')
      throw new BadRequestException('仅可重试失败任务');
    const snapshot = row.snapshot ?? {};
    const previousReferences = Array.isArray(snapshot.allowedReferences)
      ? (snapshot.allowedReferences as string[])
      : [];
    if (
      snapshot.reportVersion !== 'v2' &&
      // 手填报告没有 PDF 片段，重试必须保留教师内容而不是重新匹配页面。
      !(
        Array.isArray(snapshot.courseSelections) &&
        snapshot.courseSelections.some(
          (selection: CourseSelection) => selection.manualContent !== undefined,
        )
      ) &&
      row.periodType !== 'term' &&
      row.courseScope &&
      Array.isArray(snapshot.courseDocuments)
    ) {
      const sources = snapshot.courseDocuments as Array<{
        id: string;
        fileName: string;
        units?: string[];
        pages: Array<{ page: number; text: string }>;
      }>;
      const selected = selectCoursePages(
        sources.map((source) => ({
          id: source.id,
          fileName: source.fileName,
          confirmedUnits: source.units ?? [],
          sourcePages: source.pages,
        })),
        row.courseScope,
        row.periodType,
      ).filter((document) => document.pages.length);
      if (!selected.length)
        throw new BadRequestException(
          '原任务的课程片段未匹配到授课范围，请核对范围后重新生成',
        );
      const allowed = new Set(previousReferences);
      row.snapshot = {
        ...snapshot,
        courseDocuments: selected,
        allowedReferences: [
          ...previousReferences.filter(
            (reference) => !reference.startsWith('course:'),
          ),
          ...selected
            .flatMap((document) =>
              document.pages.map(
                (page) => `course:${document.id}:p${page.page}`,
              ),
            )
            .filter((reference) => allowed.has(reference)),
        ],
      };
    }
    row.status = 'queued';
    row.errorMessage = null;
    await this.reports.save(row);
    await this.log('report-retried', {
      reportId: id,
      details: {
        previousCourseReferences: previousReferences.filter((reference) =>
          reference.startsWith('course:'),
        ),
        courseReferences: (
          (row.snapshot?.allowedReferences ?? []) as string[]
        ).filter((reference) => reference.startsWith('course:')),
      },
    });
    return this.currentReportDto(row);
  }

  private validateContent(
    content: Record<string, unknown>,
    snapshot: Record<string, unknown>,
  ) {
    try {
      validateGeneratedReportContent(content, snapshot);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : '报告格式无效',
      );
    }
  }

  private validateRequest(input: Record<string, unknown>, isScheduled = false) {
    const period = input.period as (typeof periods)[number];
    if (!periods.includes(period))
      throw new BadRequestException('周期必须是 week、month 或 term');
    const start = parsePeriodBound(input.start, false);
    const end = parsePeriodBound(input.end, true);
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      end <= start ||
      end.getTime() - start.getTime() > 400 * 86400000
    )
      throw new BadRequestException('报告周期无效');
    const duration = end.getTime() - start.getTime();
    if (period === 'week' && duration > 7 * 86400000)
      throw new BadRequestException('周报周期不能超过 7 天');
    if (period === 'month' && duration > 31 * 86400000)
      throw new BadRequestException('月报周期不能超过 31 天');
    // 允许完整周/月/学期的未来结束日期；预览和生成仍校验学期归属及日期边界。
    const termId = String((input.termId ?? '') as string);
    const subjectId =
      input.reportVersion === 'v2'
        ? '*'
        : String((input.subjectId ?? '') as string);
    const studentIds = Array.isArray(input.studentIds)
      ? [...new Set(input.studentIds.map(String))]
      : [];
    // 同步生成限制 30 人避免请求超时与手工批阅过载；离线守护队列与阶段任务支持整班批量生成（上限 200 人）
    const maxStudents = isScheduled ? 200 : 30;
    if (
      !termId ||
      !subjectId ||
      (subjectId === '*' && input.reportVersion !== 'v2') ||
      studentIds.length < 1 ||
      studentIds.length > maxStudents
    )
      throw new BadRequestException(
        isScheduled
          ? `请选择学期、学科及 1 至 ${maxStudents} 名学生`
          : '请选择学期、学科及 1 至 30 名学生',
      );
    return { period, start, end, termId, subjectId, studentIds };
  }

  /** 旧学科报告缺少学生信息时补充读取展示，不改写原报告快照。 */
  async subjectReportStudent(studentId: string, teacherId: string) {
    const students = await this.students.find({ where: { teacherId } });
    const student = students.find((item) =>
      this.getStudentCandidateIds(item, teacherId).includes(studentId),
    );
    return student
      ? {
          name: student.name,
          className: student.className,
          studentPhoto: await this.photoForStudent(student, teacherId),
        }
      : null;
  }

  /** 学科报告复用同一学生身份、头像与周期截止形态口径。 */
  async subjectReportPresentation(studentId: string, end: Date) {
    const [student] = await this.findStudents([studentId]);
    return {
      student: student!,
      studentPhoto: await this.photoForStudent(student!),
      ...(await this.petForPeriod(student!, end)),
    };
  }

  private petForPeriod(student: PetStudentEntity, end: Date) {
    return petAppearanceAtReportEnd(
      this.students.manager.getRepository(PetStateHistoryEntity),
      this.teacher.teacherId,
      student.id,
      end,
    );
  }

  /** Refresh only score presentation; original generation references and teacher prose
   * remain intact. Publication reads through its transaction before freezing the result. */
  private async currentReportScoreSummary(
    row: SemesterReportEntity,
    manager?: EntityManager,
  ) {
    // Audited repairs freeze only the presentation evidence, leaving AI citations intact.
    if (
      row.snapshot?.reportScoreSummaryRepaired === true &&
      row.snapshot.reportScoreSummary
    )
      return row.snapshot.reportScoreSummary;
    const savedStudent = row.snapshot?.student as { id?: string } | undefined;
    let student:
      | (Pick<PetStudentEntity, 'id'> & Partial<PetStudentEntity>)
      | undefined;
    try {
      const found = await this.findStudents([
        savedStudent?.id || row.studentId,
      ]);
      student = found[0];
    } catch {
      student = savedStudent?.id
        ? { id: savedStudent.id }
        : { id: row.studentId };
    }
    return this.scoreSummary(
      student ?? { id: row.studentId },
      row.periodStart,
      row.periodEnd,
      manager?.getRepository(PetEvaluationRecordEntity),
    );
  }

  /** Draft reads are current but never rewrite the saved report or its edit timestamp. */
  private async currentReportDto(row: SemesterReportEntity) {
    if (
      row.status !== 'draft' ||
      row.snapshot?.reportVersion !== 'v2' ||
      !row.content
    )
      return this.reportDto(row);
    return this.reportDto({
      ...row,
      snapshot: {
        ...row.snapshot,
        reportScoreSummary: await this.currentReportScoreSummary(row),
      },
    });
  }

  /** Keep full persisted identities. A current school number can be reassigned. */
  private getStudentCandidateIds(
    student: {
      id: string;
      logicalId?: string | null;
    },
    teacherId = this.teacher.teacherId,
  ): string[] {
    const prefix = `${teacherId}:`;
    const candidates = new Set<string>();
    for (const id of [student.id, student.logicalId]) {
      if (!id) continue;
      candidates.add(id);
      if (id.startsWith(prefix)) {
        candidates.add(id.slice(prefix.length));
      } else if (prefix.length + id.length <= 64) {
        candidates.add(prefix + id);
      }
    }
    return [...candidates];
  }

  private async scoreSummary(
    student: Pick<PetStudentEntity, 'id'> &
      Partial<
        Pick<PetStudentEntity, 'logicalId' | 'classId' | 'studentNo' | 'name'>
      >,
    start: Date,
    end: Date,
    records = this.records,
  ) {
    const candidateIds = this.getStudentCandidateIds(student);
    const query = records
      .createQueryBuilder('record')
      .where('record.teacher_id = :teacherId', {
        teacherId: this.teacher.teacherId,
      });

    if (candidateIds.length === 1) {
      query.andWhere('record.student_id = :studentId', {
        studentId: candidateIds[0],
      });
    } else {
      query.andWhere('record.student_id IN (:...candidateIds)', {
        candidateIds,
      });
    }

    const included = await query
      .andWhere('record.created_at >= :start AND record.created_at < :end', {
        start,
        end,
      })
      .orderBy('record.created_at', 'ASC')
      .getMany();
    return {
      scope: 'overall',
      // Aggregate before capping saved details so every period event is counted.
      positiveItems: positiveScoreItems(included),
      positive: included
        .filter((r) => r.delta > 0)
        .reduce((n, r) => n + r.delta, 0),
      negative: included
        .filter((r) => r.delta < 0)
        .reduce((n, r) => n + r.delta, 0),
      net: included.reduce((n, r) => n + r.delta, 0),
      count: included.length,
      records: included.slice(0, 80).map((r) => ({
        id: r.id,
        category: r.category,
        label: r.label,
        delta: r.delta,
        note: r.note,
        createdAt: r.createdAt,
      })),
    };
  }

  private async findStudents(ids: string[]) {
    const teacherId = this.teacher.teacherId;
    const rows = await this.students.find({ where: { teacherId } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byAlias = new Map<string, PetStudentEntity | null>();
    for (const row of rows) {
      for (const alias of this.getStudentCandidateIds(row)) {
        const previous = byAlias.get(alias);
        byAlias.set(
          alias,
          previous === undefined || previous === row ? row : null,
        );
      }
    }
    const result: PetStudentEntity[] = [];
    for (const id of ids) {
      let student = byId.get(id) ?? byAlias.get(id);
      if (!student) {
        const rawId = id.startsWith(`${teacherId}:`)
          ? id.slice(teacherId.length + 1)
          : id;
        const profile = this.studentProfiles
          ? await this.studentProfiles.findOne({
              where: [
                { id, teacherId },
                { id: rawId, teacherId },
              ],
            })
          : null;
        if (profile) {
          // A legacy profile match must agree with the current roster identity.
          const existing = rows.find(
            (r) =>
              r.classId === profile.classroomId &&
              r.name === profile.name &&
              (!profile.studentNo || r.studentNo === profile.studentNo),
          );
          if (existing) {
            if (!existing.logicalId) {
              existing.logicalId = profile.id;
            }
            byId.set(id, existing);
            byId.set(profile.id, existing);
            student = existing;
          } else {
            const classroomRepo =
              this.studentProfiles?.manager?.getRepository(ClassroomEntity);
            const classroom = classroomRepo
              ? await classroomRepo.findOne({
                  where: { id: profile.classroomId, teacherId },
                })
              : null;
            student = this.students.create({
              id: `${teacherId}:${profile.id}`.slice(0, 64),
              logicalId: profile.id,
              teacherId,
              classId: profile.classroomId,
              className: classroom?.name ?? '',
              name: profile.name,
              studentNo: profile.studentNo,
              group: profile.groupName ?? '',
              score: 0,
              maxScore: 30,
              trophies: 0,
              level: 1,
              stage: '初始形态',
              petProgress: 0,
              petExperience: 0,
              petHatched: false,
              absent: false,
              completedPets: 0,
              cycleId: randomUUID(),
              revision: 0,
              completionPending: false,
              cycleRulesVersion: 1,
              rosterActive: true,
            });
            student = await this.students.save(student);
            rows.push(student);
            byId.set(student.id, student);
            byId.set(profile.id, student);
          }
        }
      }
      if (!student) throw new NotFoundException(`学生不存在：${id}`);
      result.push(student);
    }
    return result;
  }

  /**
   * 四维成长评价来源数据提取：
   * 1. 阶段报告 (targetKind === 'stage')：只读取所选时间段内的周报 (period_type = 'week')，排除阶段汇总报告。
   * 2. 学期报告 (targetKind === 'term')：只读取所选时间段/学期内的阶段汇总报告 (reportKind = 'stage')。
   */
  private async stageGrowthAssessmentSources(
    student: PetStudentEntity,
    start: Date,
    end: Date,
    targetKind: 'stage' | 'term' = 'stage',
  ) {
    const candidateIds = this.getStudentCandidateIds(student);
    if (typeof this.reports?.createQueryBuilder !== 'function') {
      return [];
    }
    const query = this.reports
      .createQueryBuilder('sourceReport')
      .where('sourceReport.teacher_id = :teacherId', {
        teacherId: this.teacher.teacherId,
      })
      .andWhere('sourceReport.student_id IN (:...studentIds)', {
        studentIds: candidateIds,
      })
      .andWhere(
        'sourceReport.period_start >= :start AND sourceReport.period_end <= :end',
        { start, end },
      )
      .andWhere('sourceReport.status IN (:...statuses)', {
        statuses: ['draft', 'published'],
      });

    if (targetKind === 'term') {
      query.andWhere(
        "(JSON_UNQUOTE(JSON_EXTRACT(sourceReport.snapshot, '$.reportKind')) = 'stage' OR JSON_UNQUOTE(JSON_EXTRACT(sourceReport.snapshot, '$.scheduledTask')) IS NOT NULL)",
      );
    } else {
      query
        .andWhere('sourceReport.period_type = :periodType', {
          periodType: 'week',
        })
        .andWhere(
          "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(sourceReport.snapshot, '$.reportKind')), '') != 'stage'",
        );
    }

    // The JSON predicate can pull a large photo snapshot into filesort.
    // Materialize only IDs and dates before sorting, as in the report list.
    const matching = query
      .clone()
      .select('sourceReport.id', 'id')
      .addSelect('sourceReport.periodStart', 'period_start')
      .limit(Number.MAX_SAFE_INTEGER);
    const ordered = await this.reports.manager
      .createQueryBuilder()
      .select('matched_sources.id', 'id')
      .from(`(${matching.getQuery()})`, 'matched_sources')
      .setParameters(matching.getParameters())
      .orderBy('matched_sources.period_start', 'ASC')
      .addOrderBy('matched_sources.id', 'ASC')
      .limit(40)
      .getRawMany<{ id: string }>();
    if (!ordered.length) return [];
    const { entities, raw } = await query
      .select([
        'sourceReport.id',
        'sourceReport.periodStart',
        'sourceReport.periodEnd',
      ])
      .addSelect(
        `JSON_OBJECT(
          'content', JSON_EXTRACT(sourceReport.content, '$.growthAssessment'),
          'teacher', JSON_EXTRACT(sourceReport.snapshot, '$.teacherInput.growthAssessment')
        )`,
        'growth_sources',
      )
      .andWhereInIds(ordered.map(({ id }) => id))
      .getRawAndEntities<{
        growth_sources: { content?: unknown; teacher?: unknown } | string;
      }>();
    const rows = new Map(
      entities.map((row, index) => [
        row.id,
        { row, growth: raw[index]!.growth_sources },
      ]),
    );
    const keys = [
      'learningReadiness',
      'communicationCooperation',
      'independenceRules',
      'overallUnderstanding',
    ] as const;
    return ordered.flatMap(({ id }) => {
      const match = rows.get(id);
      if (!match) return [];
      const { row, growth } = match;
      const { content: contentGrowth, teacher: teacherGrowth } = (
        typeof growth === 'string' ? JSON.parse(growth) : growth
      ) as { content?: unknown; teacher?: Record<string, unknown> };
      const contentSource =
        contentGrowth && typeof contentGrowth === 'object'
          ? (contentGrowth as Record<string, unknown>)
          : undefined;
      if (!contentSource && !teacherGrowth) return [];
      const growthAssessment = Object.fromEntries(
        keys.map((key) => {
          const contentValue = contentSource?.[key];
          const teacherValue = teacherGrowth?.[key];
          const value =
            typeof contentValue === 'string' && contentValue.trim()
              ? contentValue
              : teacherValue;
          return [
            key,
            typeof value === 'string' ? value.trim().slice(0, 800) : '',
          ];
        }),
      );
      if (!Object.values(growthAssessment).some(Boolean)) return [];
      return [
        {
          reportId: row.id,
          start: formatShanghaiDate(row.periodStart),
          end: formatShanghaiDate(new Date(row.periodEnd.getTime() - 1)),
          growthAssessment,
        },
      ];
    });
  }

  /** 宠物积分 ID 兼容教师前缀和旧标识；即使用学号兜底，也必须限定同一教师与班级。 */
  private async photoForStudent(
    student: PetStudentEntity,
    teacherId = this.teacher.teacherId,
  ) {
    if (!student.classId) return null;
    const scope = { teacherId, classroomId: student.classId };
    // 旧积分记录的主键可能与学生资料不同，先用逻辑身份匹配，学号仅作为兜底。
    const candidates = [
      ...new Set(
        [
          student.logicalId,
          ...this.getStudentCandidateIds(student, teacherId),
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    for (const candidate of candidates) {
      const id = candidate.startsWith(`${teacherId}:`)
        ? candidate.slice(teacherId.length + 1)
        : candidate;
      const profile = await this.studentProfiles.findOne({
        where: { ...scope, id },
      });
      if (profile) return profile.photo ?? null;
    }
    const profile = student.studentNo
      ? await this.studentProfiles.findOne({
          where: { ...scope, studentNo: student.studentNo },
        })
      : null;
    return profile?.photo ?? null;
  }

  /** Keep the selected profile's name and photo paired for stage reports. */
  private async stageStudentProfile(
    requestedId: string,
    student: PetStudentEntity,
  ) {
    const teacherId = this.teacher.teacherId;
    const ids = new Set(
      [
        requestedId,
        requestedId.startsWith(`${teacherId}:`)
          ? requestedId.slice(teacherId.length + 1)
          : requestedId,
        student.logicalId,
      ].filter((id): id is string => Boolean(id)),
    );
    for (const id of ids) {
      const profile = await this.studentProfiles.findOne({
        where: { id, teacherId },
      });
      if (profile) return profile;
    }
    return null;
  }

  private async selectedCourses(
    input: Record<string, unknown>,
    termId: string,
    subjectId: string,
    period: 'week' | 'month' | 'term',
    studentClassId?: string,
    options: { skipSubjectValidation?: boolean } = {},
  ) {
    let selections: CourseSelection[] | undefined;
    if (input.reportVersion === 'v2' || input.courseSelections !== undefined) {
      try {
        selections = parseCourseSelections(input.courseSelections, period);
        // 原版仅允许当前单一学科的明确手填来源，不能借多选参数绕过学科边界。
        if (
          input.reportVersion !== 'v2' &&
          (selections.length !== 1 ||
            selections[0]!.subjectId !== subjectId ||
            selections[0]!.manualContent === undefined ||
            selections[0]!.manualContent.trim().length < 2)
        )
          throw new Error('原版手填内容须对应当前学科，且至少填写 2 个字符');
      } catch (error) {
        throw new BadRequestException(
          error instanceof Error ? error.message : '课程选择无效',
        );
      }
    }
    const subjects = selections
      ? await Promise.all(
          selections.map(async (selection) => {
            if (options.skipSubjectValidation) {
              const found =
                typeof this.subjects?.findOne === 'function'
                  ? await this.subjects.findOne({
                      where: {
                        id: selection.subjectId,
                        teacherId: this.teacher?.teacherId,
                      },
                    })
                  : null;
              return (
                found ?? {
                  id: selection.subjectId,
                  name: '学科',
                  enabled: true,
                  performanceConfig: null,
                }
              );
            }
            return this.requireSubject(selection.subjectId);
          }),
        )
      : [];
    const found = await this.findUsableDocuments(
      termId,
      subjectId,
      String((input.classId ?? '*') as string),
    );
    const available =
      // Draft additions target one student; global previews may include all classes.
      studentClassId === undefined
        ? found
        : found.filter(
            (doc) => doc.classId === '*' || doc.classId === studentClassId,
          );
    const groups: CourseSelection[] = selections ?? [
      {
        subjectId,
        courseScope: String((input.courseScope ?? '') as string)
          .trim()
          .slice(0, 1000),
      },
    ];
    const documents = selections
      ? available.filter((document) =>
          selections.some(
            (selection) =>
              selection.manualContent === undefined &&
              selection.subjectId === document.subjectId,
          ),
        )
      : available;
    const selected = groups.flatMap((selection, index) => {
      if (selection.manualContent !== undefined) return [];

      const sources = selections
        ? documents.filter(
            (document) => document.subjectId === selection.subjectId,
          )
        : documents;
      if (selections && !sources.length)
        throw new BadRequestException(
          `${subjects[index]?.name ?? '所选学科'}没有已确认课程 PDF，请填写教学内容`,
        );
      const pages = selectCoursePages(sources, selection.courseScope, period);
      if (selections && !pages.some((document) => document.pages.length))
        throw new BadRequestException(
          `${subjects[index]?.name ?? '所选学科'}没有匹配的已确认课程页面，请核对授课范围或上传课程 PDF`,
        );
      return selections
        ? pages.filter((document) => document.pages.length)
        : pages;
    });
    const learningContents = groups.flatMap((selection, index) => {
      // Teacher-authored goals have stable IDs and subject-specific provenance;
      // they are teaching content, never evidence of the student's mastery.
      if (selection.manualContent !== undefined)
        return selection.manualContent
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((text, line) => ({
            id: `manual-${createHash('sha256')
              .update(JSON.stringify([selection.subjectId, text, line]))
              .digest('hex')
              .slice(0, 24)}`,
            section: subjects[index]!.name.slice(0, 60),
            text,
            sourceRefs: [`teacher-course:${selection.subjectId}`],
          }));

      const sources = selections
        ? documents.filter(
            (document) => document.subjectId === selection.subjectId,
          )
        : documents;
      return this.learningContents(
        sources,
        selection.courseScope,
        period,
        Boolean(selections),
      ).map((item) =>
        selections
          ? {
              ...item,
              section: `${subjects[index]!.name.slice(0, 30)} · ${item.section.slice(0, 67)}`,
            }
          : item,
      );
    });
    return {
      documents,
      selected,
      learningContents,
      selections,
      subjectName: subjects.map((subject) => subject.name).join('、'),
      reportSubjects: (selections ?? []).map((selection, index) => ({
        subjectId: selection.subjectId,
        name: subjects[index]!.name,
      })),
      courseScope: selections
        ? selections
            .map(
              (selection, index) =>
                `${subjects[index]!.name}：${selection.manualContent !== undefined ? selection.manualContent || '教学内容待补充' : selection.courseScope || '本学期全部内容'}`,
            )
            .join('；')
        : groups[0]!.courseScope,
    };
  }

  private learningContents(
    documents: ReportDocumentEntity[],
    scope: string,
    period: 'week' | 'month' | 'term',
    allCourses: boolean,
  ) {
    const items = extractLearningContents(documents, scope, period);
    if (!allCourses) return items;
    // Course headings can repeat across subjects; retain the source document in the visible group.
    return items.map((item) => {
      const document = documents.find((doc) =>
        item.sourceRefs.some((ref) => ref.startsWith(`course:${doc.id}:`)),
      );
      return {
        ...item,
        section: `${document?.fileName.slice(0, 40) ?? '课程'} · ${item.section.slice(0, 57)}`,
      };
    });
  }

  private async findUsableDocuments(
    termId: string,
    subjectId: string,
    classId: string,
  ) {
    return this.documents.find({
      where: [
        {
          teacherId: this.teacher.teacherId,
          termId,
          ...(subjectId === '*' ? {} : { subjectId, classId }),
          status: 'ready',
        },
        {
          teacherId: this.teacher.teacherId,
          termId,
          ...(subjectId === '*' ? {} : { subjectId }),
          classId: '*',
          status: 'ready',
        },
      ],
      order: { createdAt: 'ASC' },
    });
  }

  /** 新建流程只读启用学期；已有草稿可显式读取其停用学期。 */
  private async requireTerm(id: string, allowDisabled = false) {
    const row = await this.terms.findOne({
      where: {
        id,
        teacherId: this.teacher.teacherId,
        ...(allowDisabled ? {} : { enabled: true }),
      },
    });
    if (!row) throw new NotFoundException('学期不存在');
    return row;
  }
  private async requireSubject(id: string, allowDisabled = false) {
    const row = await this.subjects.findOne({
      where: {
        id,
        teacherId: this.teacher.teacherId,
        ...(allowDisabled ? {} : { enabled: true }),
      },
    });
    if (!row) throw new NotFoundException('学科不存在');
    return row;
  }
  private async findDocument(id: string) {
    const row = await this.documents.findOne({
      where: { id, teacherId: this.teacher.teacherId },
    });
    if (!row || row.status === 'deleted')
      throw new NotFoundException('课程 PDF 不存在');
    return row;
  }
  private async findReport(id: string) {
    const row = await this.reports.findOne({
      where: { id, teacherId: this.teacher.teacherId },
    });
    if (!row || row.status === 'deleted')
      throw new NotFoundException('报告不存在');
    return row;
  }
  /** Serialize publication, link creation, withdrawal and editing across tabs;
   * the report state, links and audit events commit or roll back together.
   */
  private async withReportLock<T>(
    id: string,
    action: (row: SemesterReportEntity, manager: EntityManager) => Promise<T>,
  ) {
    return this.reports.manager.transaction(async (manager) => {
      const row = await manager.getRepository(SemesterReportEntity).findOne({
        where: { id, teacherId: this.teacher.teacherId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row || row.status === 'deleted')
        throw new NotFoundException('报告不存在');
      return action(row, manager);
    });
  }
  private publicDocument(row: ReportDocumentEntity) {
    return {
      id: row.id,
      termId: row.termId,
      subjectId: row.subjectId,
      classId: row.classId,
      fileName: normalizeUploadedFileName(row.fileName),
      status: row.status,
      errorMessage: row.errorMessage,
      pageCount: row.sourcePages?.length ?? 0,
      detectedUnits: row.contentText ? detectUnits(row.contentText) : [],
      units: row.confirmedUnits?.length
        ? row.confirmedUnits
        : detectUnits(row.contentText ?? ''),
      createdAt: row.createdAt,
    };
  }
  private reportDto(row: SemesterReportEntity) {
    const isStage = row.snapshot?.reportKind === 'stage';
    const stageCustomName =
      (row.snapshot?.scheduledTask as { stageCustomName?: string } | undefined)
        ?.stageCustomName ||
      (row.snapshot as { stageCustomName?: string } | undefined)
        ?.stageCustomName ||
      (row.content as { stageCustomName?: string } | undefined)
        ?.stageCustomName ||
      (row.content as { stageTitle?: string } | undefined)?.stageTitle ||
      undefined;

    let content = row.content
      ? {
          ...row.content,
          ...reportVisualsForSnapshot(row.snapshot ?? {}),
          learningContents:
            row.content.learningContents ?? learningContentsForReport(row),
          scoreDetails: scoreDetailsForSnapshot(row.snapshot ?? {}),
          stageCustomName: stageCustomName || undefined,
          stageTitle: stageCustomName || undefined,
        }
      : null;

    if (content && stageCustomName) {
      content = replaceStageTerm(content, stageCustomName);
    }

    return {
      id: row.id,
      reportVersion: row.snapshot?.reportVersion ?? 'v1',
      isStageReport: isStage,
      stageCustomName,
      courseSelections: this.reportCourseSelections(row),
      subjectName: row.snapshot?.subjectName,
      termId: row.termId,
      subjectId: row.subjectId,
      studentId: row.studentId,
      studentName: row.studentName,
      className: row.className,
      period: isStage ? 'stage' : row.periodType,
      start: row.periodStart,
      end: row.periodEnd,
      startDate: row.periodStart
        ? formatShanghaiDate(row.periodStart)
        : undefined,
      endDate: row.periodEnd
        ? formatShanghaiDate(new Date(row.periodEnd.getTime() - 1))
        : undefined,
      scoreScope: row.scoreScope,
      status: row.status,
      content,
      keywords: row.keywords,
      teacherObservation: row.teacherObservation,
      courseScope: row.courseScope,
      errorMessage: row.errorMessage,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt ?? null,
      publishedAt: row.publishedAt,
      generationMode: row.snapshot?.generationMode ?? null,
    };
  }
  private async activeShare(reportId: string) {
    try {
      const row = await this.shares.findOne({
        where: {
          reportId,
          teacherId: this.teacher.teacherId,
          revokedAt: IsNull(),
        },
      });
      if (!row || (row.expiresAt && row.expiresAt < new Date())) return null;
      const token = this.decrypt(row.tokenCiphertext);
      if (!token) return null;
      return {
        id: row.id,
        url: this.shareUrl(token),
        expiresAt: row.expiresAt,
      };
    } catch {
      // 密钥未配置或解密失败时降级返回 null，避免阻塞整个报告列表加载
      return null;
    }
  }
  private async log(
    action: string,
    input: {
      reportId?: string;
      documentId?: string;
      details?: Record<string, unknown>;
    } = {},
    manager?: EntityManager,
  ) {
    const events = manager
      ? manager.getRepository(ReportEventEntity)
      : this.events;
    let details = input.details ?? null;
    // Publication/link events also need the contemporaneous report body, not
    // just status metadata. Read under the caller's report lock/transaction.
    if (
      manager &&
      input.reportId &&
      !details?.revision &&
      [
        'report-published',
        'report-unpublished',
        'share-created',
        'share-revoked',
      ].includes(action)
    ) {
      const report = await manager.getRepository(SemesterReportEntity).findOne({
        where: { id: input.reportId, teacherId: this.teacher.teacherId },
      });
      if (report?.content)
        details = {
          ...details,
          revision: { schema: 1, after: captureReportVersion(report) },
        };
    }
    await events.save(
      events.create({
        id: randomUUID(),
        teacherId: this.teacher.teacherId,
        reportId: input.reportId ?? null,
        documentId: input.documentId ?? null,
        action,
        details,
      }),
    );
  }
  private validDate(value: unknown): value is string {
    return (
      typeof value === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
      new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
    );
  }
  private errorText(error: unknown) {
    return (error instanceof Error ? error.message : '处理失败').slice(0, 500);
  }
  private tokenHash(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }
  private shareUrl(token: string) {
    return `${readReportPublicBaseUrl()}/r/${token}`;
  }
  private key() {
    return readReportShareKey();
  }
  private encrypt(text: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const encrypted = Buffer.concat([
      cipher.update(text, 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
      'base64',
    );
  }
  private decrypt(value: string): string | null {
    // 密文结构为 12 字节 IV + 16 字节 GCM Auth Tag + 密文主体。
    // 当密钥变更、数据损坏或 GCM 校验不通过时返回 null，由调用方平滑降级或重新生成。
    try {
      const packed = Buffer.from(value, 'base64');
      if (packed.length < 28) return null;
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.key(),
        packed.subarray(0, 12),
      );
      decipher.setAuthTag(packed.subarray(12, 28));
      return Buffer.concat([
        decipher.update(packed.subarray(28)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return null;
    }
  }
}

function shanghaiMidnight(value: string | Date) {
  const date =
    value instanceof Date ? formatShanghaiDate(value) : value.slice(0, 10);
  return new Date(`${date}T00:00:00+08:00`);
}

function parseDatabaseDate(value: Date | string | null | undefined) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  // MySQL DATETIME has no timezone. Interpret the driver's raw string in the
  // application's Shanghai timezone so CI/server host timezone cannot shift it.
  const mysqlDateTime =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(value);
  const parsed = new Date(
    mysqlDateTime ? `${mysqlDateTime[1]}T${mysqlDateTime[2]}+08:00` : value,
  );
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseDatabaseTimestamp(value: Date | string | null | undefined) {
  return parseDatabaseDate(value)?.getTime() ?? 0;
}

function parsePeriodBound(value: unknown, exclusiveEnd: boolean) {
  if (typeof value !== 'string') return new Date(Number.NaN);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const start = shanghaiMidnight(value);
    return exclusiveEnd ? new Date(start.getTime() + 86400000) : start;
  }
  return new Date(value);
}
