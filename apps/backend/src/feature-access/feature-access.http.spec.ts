import {
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { firstValueFrom, toArray } from 'rxjs';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { AdminController } from '../admin/admin.controller';
import { AdminService } from '../admin/admin.service';
import { AdminAuthGuard } from '../admin/auth/admin-auth.guard';
import { AdminAuthService } from '../admin/auth/admin-auth.service';
import { AnalyticsController } from '../analytics/analytics.controller';
import { AnalyticsService } from '../analytics/analytics.service';
import { TeacherAuthGuard } from '../auth/teacher-auth.guard';
import { CountdownController } from '../countdown/countdown.controller';
import { CountdownService } from '../countdown/countdown.service';
import { FeedbackController } from '../feedback/feedback.controller';
import { FeedbackService } from '../feedback/feedback.service';
import { GachaMachineController } from '../gacha-machine/gacha-machine.controller';
import { GachaMachineService } from '../gacha-machine/gacha-machine.service';
import { PetPointsController } from '../pet-points/pet-points.controller';
import { PetPointsService } from '../pet-points/pet-points.service';
import { RandomPickerController } from '../random-picker/random-picker.controller';
import { RandomPickerService } from '../random-picker/random-picker.service';
import { SeatingChartController } from '../seating-chart/seating-chart.controller';
import { SeatingChartService } from '../seating-chart/seating-chart.service';
import { SemesterReportsController } from '../semester-reports/semester-reports.controller';
import { SemesterReportsService } from '../semester-reports/semester-reports.service';
import { SemesterReportWorker } from '../semester-reports/semester-report.worker';
import {
  ReportDocumentEntity,
  SemesterReportEntity,
} from '../semester-reports/semester-report.entity';
import { ScheduledTasksEventsService } from '../semester-reports/scheduled-tasks-events.service';
import { StickyNotesController } from '../sticky-notes/sticky-notes.controller';
import { StickyNotesService } from '../sticky-notes/sticky-notes.service';
import { StudentsController } from '../students/students.controller';
import { StudentsService } from '../students/students.service';
import { SubjectReportsController } from '../subject-reports/subject-reports.controller';
import { SubjectReportsService } from '../subject-reports/subject-reports.service';
import { SubjectReportSubjectEntity } from '../subject-reports/subject-report.entity';
import { TaskStatsController } from '../task-stats/task-stats.controller';
import { TaskStatsService } from '../task-stats/task-stats.service';
import { TeacherAuthController } from '../teacher-auth/teacher-auth.controller';
import { TeacherAuthService } from '../teacher-auth/teacher-auth.service';
import { ReportAiTeacherPermissionEntity } from '../admin/entities/report-ai-teacher-permission.entity';
import {
  FEATURE_ACCESS_CATALOG,
  FEATURE_ACCESS_DENIED_CODE,
  FEATURE_ACCESS_DENIED_MESSAGE,
  TRIAL_EXPIRED_MESSAGE,
  TRIAL_EXPIRED_REASON,
  type FeatureKey,
} from './feature-access.catalog';
import { FeatureAccessDatabase } from './feature-access.database';
import { FeatureAccessGuard } from './feature-access.guard';
import { FeatureAccessService } from './feature-access.service';

describe('Feature access HTTP, cross-feature, worker and SSE enforcement', () => {
  let app: INestApplication;
  let teacherAllowed: Record<string, FeatureKey[]>;
  let teacherExpirations: Record<string, Record<string, string> | null>;
  let teacherVersions: Record<string, number>;
  let serviceSpies: Record<string, jest.Mock>;
  let featureAccessService: FeatureAccessService;
  let analyticsDatabaseSave: jest.Mock;

  beforeEach(async () => {
    teacherAllowed = {
      'teacher-a': FEATURE_ACCESS_CATALOG.map((item) => item.key),
      'teacher-empty': [],
      'teacher-pet-only': ['pet-points'],
      'teacher-task-only': ['task-stats'],
      'teacher-seat-only': ['seating-chart'],
      'teacher-semester-only': ['semester-reports'],
      'teacher-subject-only': ['subject-reports'],
      'teacher-trial': FEATURE_ACCESS_CATALOG.map((item) => item.key),
      'teacher-unbound': FEATURE_ACCESS_CATALOG.map((item) => item.key),
    };
    teacherExpirations = {
      'teacher-trial': {
        'semester-reports': new Date(Date.now() + 5 * 86_400_000).toISOString(),
        'subject-reports': new Date(Date.now() + 5 * 86_400_000).toISOString(),
      },
    };
    teacherVersions = Object.fromEntries(
      Object.keys(teacherAllowed).map((id) => [id, 1]),
    );
    analyticsDatabaseSave = jest.fn().mockResolvedValue(undefined);

    const featureDb = {
      teacherExists: jest.fn(async (id: string) => id in teacherAllowed),
      findByTeacherId: jest.fn(async (id: string) => {
        if (!(id in teacherAllowed)) return null;
        return {
          teacherId: id,
          featureKeys: teacherAllowed[id],
          featureExpirations: teacherExpirations[id] ?? null,
          version: teacherVersions[id] ?? 1,
          updatedBy: id === 'teacher-trial' ? null : 'admin-1',
          updatedAt: new Date('2026-12-03T08:00:00.000Z'),
        };
      }),
      saveExplicitAccess: jest.fn(
        async (
          id: string,
          keys: FeatureKey[],
          expectedVersion: number,
          adminId: string | null,
        ) => {
          if (!(id in teacherAllowed)) return { status: 'not_found' as const };
          if ((teacherVersions[id] ?? 0) !== expectedVersion) {
            return { status: 'conflict' as const };
          }
          teacherAllowed[id] = keys;
          teacherExpirations[id] = null;
          teacherVersions[id] = expectedVersion + 1;
          return {
            status: 'saved' as const,
            row: {
              teacherId: id,
              featureKeys: keys,
              featureExpirations: null,
              version: teacherVersions[id],
              updatedBy: adminId,
              updatedAt: new Date('2026-12-03T08:05:00.000Z'),
            },
          };
        },
      ),
      findTeacherClassroomsReadOnly: jest.fn(async (teacherId: string) => [
        {
          id: `class-${teacherId}`,
          name: '一年级一班',
          groups: ['一组'],
          students: [
            {
              id: `class-${teacherId}:s1`,
              name: '小明',
              studentNo: '01',
              group: '一组',
              photo: null,
            },
          ],
        },
      ]),
    };

    serviceSpies = {
      countdown: jest.fn().mockResolvedValue({ id: 'cd-1' }),
      randomPicker: jest.fn().mockResolvedValue([]),
      studentsList: jest.fn().mockResolvedValue([]),
      studentsCreate: jest.fn().mockResolvedValue({ id: 'c1' }),
      studentsPhoto: jest.fn().mockResolvedValue({ id: 's1' }),
      taskStats: jest.fn().mockResolvedValue([]),
      seatingChart: jest.fn().mockResolvedValue([]),
      petPoints: jest.fn().mockResolvedValue({ students: [] }),
      gacha: jest.fn().mockResolvedValue({ rewards: [] }),
      stickyNotes: jest.fn().mockResolvedValue([]),
      semesterReports: jest.fn().mockResolvedValue([]),
      semesterUpload: jest.fn().mockResolvedValue({ id: 'doc-1' }),
      semesterStudentOptions: jest.fn().mockResolvedValue({
        students: [
          {
            id: 's1',
            name: '小明',
            studentNo: '01',
            classId: 'c1',
            className: '一年级一班',
            score: 12,
            petId: 'pet-1',
            petName: '小狐狸',
            stage: '成长态',
            level: 2,
            petHatched: true,
            completedPets: 0,
          },
        ],
      }),
      semesterPublic: jest.fn().mockResolvedValue({ id: 'pub-1' }),
      subjectReports: jest.fn().mockResolvedValue([]),
      subjectUpload: jest.fn().mockResolvedValue({ id: 'sub-doc-1' }),
      subjectStudentOptions: jest.fn().mockResolvedValue({
        students: [
          {
            id: 's1',
            name: '小明',
            studentNo: '01',
            classId: 'c1',
            className: '一年级一班',
            score: 12,
            petId: null,
            petName: null,
            stage: '初始形态',
            level: 1,
            petHatched: false,
            completedPets: 0,
          },
        ],
      }),
      subjectPublic: jest.fn().mockResolvedValue({ id: 'sub-pub-1' }),
      feedback: jest.fn().mockResolvedValue({ id: 'fb-1' }),
      logout: jest.fn().mockResolvedValue({ loggedOut: true }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [
        AdminController,
        TeacherAuthController,
        AnalyticsController,
        CountdownController,
        RandomPickerController,
        StudentsController,
        TaskStatsController,
        SeatingChartController,
        PetPointsController,
        GachaMachineController,
        StickyNotesController,
        SemesterReportsController,
        SubjectReportsController,
        FeedbackController,
      ],
      providers: [
        { provide: FeatureAccessDatabase, useValue: featureDb },
        FeatureAccessService,
        {
          provide: AdminAuthService,
          useValue: {
            authenticate: jest.fn(async (token: string) => {
              if (token === 'valid-admin-cookie') {
                return { id: 'admin-1', username: 'root-admin' };
              }
              throw new UnauthorizedException('管理员未登录');
            }),
          },
        },
        {
          provide: TeacherAuthService,
          useValue: {
            authenticate: jest.fn(async (token: string) => {
              if (token.startsWith('token:')) {
                const id = token.slice('token:'.length);
                return {
                  id,
                  username: id,
                  name: id,
                  email:
                    id === 'teacher-unbound'
                      ? `${id}@example.com`
                      : `${id}@qq.com`,
                  avatar: '',
                  status: 'active',
                  emailBindingRequired: id === 'teacher-unbound',
                };
              }
              throw new UnauthorizedException('未登录');
            }),
            logout: serviceSpies.logout,
            sendBindEmailCode: jest.fn().mockResolvedValue({
              sent: true,
              email: 'bound@qq.com',
              cooldownSeconds: 60,
              expiresInMinutes: 10,
              message: '验证码已发送',
            }),
            confirmBindEmail: jest.fn().mockResolvedValue({
              id: 'teacher-unbound',
              username: 'teacher-unbound',
              name: 'teacher-unbound',
              email: 'bound@qq.com',
              avatar: '',
              status: 'active',
              emailBindingRequired: false,
              message: '邮箱绑定成功',
            }),
          },
        },
        {
          provide: AdminService,
          inject: [FeatureAccessService],
          useFactory: (fa: FeatureAccessService) => ({
            teacherFeatureAccess: (id: string) => fa.getAdminTeacherAccess(id),
            updateTeacherFeatureAccess: (
              id: string,
              body: unknown,
              adminId: string | null,
            ) => fa.updateAdminTeacherAccess(id, body, adminId),
          }),
        },
        {
          provide: AnalyticsService,
          inject: [FeatureAccessService],
          useFactory: (fa: FeatureAccessService) =>
            new AnalyticsService(
              { saveEvent: analyticsDatabaseSave } as never,
              fa,
            ),
        },
        {
          provide: CountdownService,
          useValue: { findState: serviceSpies.countdown },
        },
        {
          provide: RandomPickerService,
          useValue: { findClasses: serviceSpies.randomPicker },
        },
        {
          provide: StudentsService,
          useValue: {
            findClassrooms: serviceSpies.studentsList,
            createClassroom: serviceSpies.studentsCreate,
            setStudentPhoto: serviceSpies.studentsPhoto,
          },
        },
        {
          provide: TaskStatsService,
          useValue: { findAll: serviceSpies.taskStats },
        },
        {
          provide: SeatingChartService,
          useValue: { findAll: serviceSpies.seatingChart },
        },
        {
          provide: PetPointsService,
          useValue: { overview: serviceSpies.petPoints },
        },
        {
          provide: GachaMachineService,
          useValue: { overview: serviceSpies.gacha },
        },
        {
          provide: StickyNotesService,
          useValue: { findAll: serviceSpies.stickyNotes },
        },
        {
          provide: SemesterReportsService,
          useValue: {
            listReports: serviceSpies.semesterReports,
            uploadDocument: serviceSpies.semesterUpload,
            listStudentOptions: serviceSpies.semesterStudentOptions,
            publicReport: serviceSpies.semesterPublic,
          },
        },
        {
          provide: SubjectReportsService,
          useValue: {
            listReports: serviceSpies.subjectReports,
            uploadDocument: serviceSpies.subjectUpload,
            listStudentOptions: serviceSpies.subjectStudentOptions,
            publicReport: serviceSpies.subjectPublic,
          },
        },
        {
          provide: FeedbackService,
          useValue: { create: serviceSpies.feedback },
        },
        { provide: APP_GUARD, useClass: AdminAuthGuard },
        { provide: APP_GUARD, useClass: TeacherAuthGuard },
        { provide: APP_GUARD, useClass: FeatureAccessGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    featureAccessService = moduleRef.get(FeatureAccessService);
  });

  afterEach(async () => {
    await app.close();
  });

  it('enforces admin authentication, credential isolation, CSRF header, and 200 save response (A1/A3)', async () => {
    const server = app.getHttpServer();

    // 未登录访问 Admin -> 401
    await request(server)
      .get('/admin/teachers/teacher-a/feature-access')
      .expect(401);

    // 教师凭据访问 Admin -> 401
    await request(server)
      .get('/admin/teachers/teacher-a/feature-access')
      .set('Authorization', 'Bearer token:teacher-a')
      .expect(401);

    // 缺少 X-Admin-Request 写请求 -> 403
    await request(server)
      .post('/admin/teachers/teacher-a/feature-access')
      .set('Cookie', 'classroom_admin=valid-admin-cookie')
      .send({ allowedFeatureKeys: [], expectedVersion: 1 })
      .expect(403);

    // 正常管理员读取与保存返回 200
    const getRes = await request(server)
      .get('/admin/teachers/teacher-a/feature-access')
      .set('Cookie', 'classroom_admin=valid-admin-cookie')
      .expect(200);
    expect(getRes.body.features).toHaveLength(11);
    expect(getRes.body.version).toBe(1);

    const postRes = await request(server)
      .post('/admin/teachers/teacher-a/feature-access')
      .set('Cookie', 'classroom_admin=valid-admin-cookie')
      .set('X-Admin-Request', '1')
      .send({ allowedFeatureKeys: ['countdown'], expectedVersion: 1 })
      .expect(200);
    expect(postRes.body.allowedFeatureKeys).toEqual(['countdown']);
    expect(postRes.body.version).toBe(2);
  });

  it('allows self-identity, feature-access snapshot, and logout when all features are disabled, while rejecting teacherId override (B6)', async () => {
    const server = app.getHttpServer();
    const auth = 'Bearer token:teacher-empty';

    await request(server)
      .get('/auth/teacher/me')
      .set('Authorization', auth)
      .expect(200);

    const selfRes = await request(server)
      .get('/auth/teacher/feature-access')
      .set('Authorization', auth)
      .expect(200);
    expect(selfRes.headers['cache-control']).toBe('no-store');
    expect(selfRes.body).toEqual({
      teacherId: 'teacher-empty',
      allowedFeatureKeys: [],
      version: 1,
      serverNow: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      trials: [],
    });

    // 不接受外部指定 teacherId
    await request(server)
      .get('/auth/teacher/feature-access?teacherId=teacher-a')
      .set('Authorization', auth)
      .expect(400);

    await request(server)
      .post('/auth/teacher/logout')
      .set('Authorization', auth)
      .send({})
      .expect(201);
    expect(serviceSpies.logout).toHaveBeenCalledTimes(1);
  });

  it('rejects all 11 business endpoints including multipart uploads before services execute when feature is revoked (B3)', async () => {
    const server = app.getHttpServer();
    const auth = 'Bearer token:teacher-empty';

    const cases: Array<{
      method: 'get' | 'post';
      path: string;
      featureKey: FeatureKey;
      spy: string;
    }> = [
      {
        method: 'get',
        path: '/countdown',
        featureKey: 'countdown',
        spy: 'countdown',
      },
      {
        method: 'get',
        path: '/random-picker/classes',
        featureKey: 'random-picker',
        spy: 'randomPicker',
      },
      {
        method: 'get',
        path: '/classes',
        featureKey: 'students',
        spy: 'studentsList',
      },
      {
        method: 'post',
        path: '/classes',
        featureKey: 'students',
        spy: 'studentsCreate',
      },
      {
        method: 'get',
        path: '/task-stats',
        featureKey: 'task-stats',
        spy: 'taskStats',
      },
      {
        method: 'get',
        path: '/seating-charts',
        featureKey: 'seating-chart',
        spy: 'seatingChart',
      },
      {
        method: 'get',
        path: '/pet-points',
        featureKey: 'pet-points',
        spy: 'petPoints',
      },
      {
        method: 'get',
        path: '/gacha-machine',
        featureKey: 'gacha-machine',
        spy: 'gacha',
      },
      {
        method: 'get',
        path: '/sticky-notes',
        featureKey: 'sticky-notes',
        spy: 'stickyNotes',
      },
      {
        method: 'get',
        path: '/semester-reports/reports',
        featureKey: 'semester-reports',
        spy: 'semesterReports',
      },
      {
        method: 'get',
        path: '/subject-reports/reports',
        featureKey: 'subject-reports',
        spy: 'subjectReports',
      },
      {
        method: 'post',
        path: '/feedback',
        featureKey: 'feedback',
        spy: 'feedback',
      },
    ];

    for (const c of cases) {
      const req = request(server);
      const res = await req[c.method](c.path)
        .set('Authorization', auth)
        .expect(403);
      expect(res.body).toMatchObject({
        statusCode: 403,
        code: FEATURE_ACCESS_DENIED_CODE,
        message: FEATURE_ACCESS_DENIED_MESSAGE,
        featureKey: c.featureKey,
      });
      expect(serviceSpies[c.spy]).not.toHaveBeenCalled();
    }

    // 上传接口在 FileInterceptor 之前就被守卫拒绝，业务层和文件解析都不执行
    const uploadCases = [
      {
        path: '/classes/c1/students/s1/photo',
        featureKey: 'students',
        spy: 'studentsPhoto',
      },
      {
        path: '/semester-reports/course-documents',
        featureKey: 'semester-reports',
        spy: 'semesterUpload',
      },
      {
        path: '/subject-reports/course-documents',
        featureKey: 'subject-reports',
        spy: 'subjectUpload',
      },
    ];
    for (const u of uploadCases) {
      const res = await request(server)
        .post(u.path)
        .set('Authorization', auth)
        .attach('file', Buffer.from('%PDF-1.4 dummy'), 'lesson.pdf')
        .expect(403);
      expect(res.body.code).toBe(FEATURE_ACCESS_DENIED_CODE);
      expect(res.body.featureKey).toBe(u.featureKey);
      expect(serviceSpies[u.spy]).not.toHaveBeenCalled();
    }

    // 统计上报接口同样校验功能授权，拒绝打开事件不入库
    const analyticsRes = await request(server)
      .post('/analytics/events')
      .set('Authorization', auth)
      .send({
        feature: 'countdown',
        kind: 'open',
        eventId: '11111111-1111-4111-8111-111111111111',
      })
      .expect(403);
    expect(analyticsRes.body.code).toBe(FEATURE_ACCESS_DENIED_CODE);
    expect(analyticsDatabaseSave).not.toHaveBeenCalled();
  });

  it('enforces cross-feature read-only endpoints without expanding /classes or /pet-points permissions (D1/D2/D3/D6)', async () => {
    const server = app.getHttpServer();

    // D1 & D3: 仅授权任务统计/座位表/宠物积分之一可访问只读名册，但 /classes 读写均拒绝
    for (const teacherId of [
      'teacher-task-only',
      'teacher-seat-only',
      'teacher-pet-only',
    ]) {
      const auth = `Bearer token:${teacherId}`;
      const roster = await request(server)
        .get('/auth/teacher/feature-context/classrooms')
        .set('Authorization', auth)
        .expect(200);
      expect(roster.body).toEqual([
        expect.objectContaining({
          id: `class-${teacherId}`,
          name: '一年级一班',
        }),
      ]);
      await request(server)
        .get('/classes')
        .set('Authorization', auth)
        .expect(403);
      await request(server)
        .post('/classes')
        .set('Authorization', auth)
        .send({ name: '偷建班级' })
        .expect(403);
      expect(serviceSpies.studentsCreate).not.toHaveBeenCalled();
    }

    // 三个功能都未开通时也不能读取共享班级名册
    await request(server)
      .get('/auth/teacher/feature-context/classrooms')
      .set('Authorization', 'Bearer token:teacher-semester-only')
      .expect(403);

    // D2: 仅授权学期报告/学科报告可读取各自选人摘要，不能访问 /pet-points 或 /classes
    const semOpts = await request(server)
      .get('/semester-reports/student-options')
      .set('Authorization', 'Bearer token:teacher-semester-only')
      .expect(200);
    expect(semOpts.body.students).toHaveLength(1);
    await request(server)
      .get('/pet-points')
      .set('Authorization', 'Bearer token:teacher-semester-only')
      .expect(403);

    const subOpts = await request(server)
      .get('/subject-reports/student-options')
      .set('Authorization', 'Bearer token:teacher-subject-only')
      .expect(200);
    expect(subOpts.body.students).toHaveLength(1);
    await request(server)
      .get('/pet-points')
      .set('Authorization', 'Bearer token:teacher-subject-only')
      .expect(403);

    // D6: 公开家长报告不受教师功能撤权影响
    await request(server)
      .get(
        '/semester-reports/public/reports/valid-public-token-012345678901234567890123',
      )
      .expect(200);
    await request(server)
      .get(
        '/subject-reports/public/reports/valid-public-token-012345678901234567890123',
      )
      .expect(200);
  });

  it('enforces all 4 combinations of semester-reports feature access and AI report permission (D4)', async () => {
    const buildReportsService = (hasFeature: boolean, hasAi: boolean) => {
      const fa = {
        assertFeatureAccess: jest.fn(async (_tid: string, key: string) => {
          if (!hasFeature) {
            throw featureAccessService.createDeniedException(key);
          }
        }),
      };
      const reports = {
        manager: {
          existsBy: jest.fn().mockResolvedValue(hasAi),
        },
      };
      return new SemesterReportsService(
        {} as never,
        {} as never,
        {} as never,
        reports as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { teacherId: 't-combo' } as never,
        {} as never,
        undefined,
        fa as never,
      );
    };

    // 1. 无学期报告 + 无 AI -> 功能拒绝
    await expect(
      buildReportsService(false, false).createScheduledTask({
        name: '阶段',
        executeAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).rejects.toMatchObject({
      response: { code: FEATURE_ACCESS_DENIED_CODE },
    });

    // 2. 无学期报告 + 有 AI -> 仍被学期报告功能权限拦截
    await expect(
      buildReportsService(false, true).createScheduledTask({
        name: '阶段',
        executeAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).rejects.toMatchObject({
      response: { code: FEATURE_ACCESS_DENIED_CODE },
    });

    // 3. 有学期报告 + 无 AI -> AI 阶段汇总被 AI 权限拒绝，周报普通流程不被 403 阻断
    await expect(
      buildReportsService(true, false).createScheduledTask({
        name: '阶段',
        executeAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).rejects.toMatchObject({
      response: { code: 'AI_REPORT_PERMISSION_DENIED' },
    });
    let weeklyThrewForbidden = false;
    try {
      await buildReportsService(true, false).generate({ period: 'week' });
    } catch (err) {
      if (err instanceof ForbiddenException) weeklyThrewForbidden = true;
    }
    expect(weeklyThrewForbidden).toBe(false);

    // 4. 有学期报告 + 有 AI -> 通过全部权限检查进入参数校验（不抛 ForbiddenException）
    let bothThrewForbidden = false;
    try {
      await buildReportsService(true, true).createScheduledTask({
        name: '',
        executeAt: new Date(Date.now() + 60_000).toISOString(),
      });
    } catch (err) {
      if (err instanceof ForbiddenException) bothThrewForbidden = true;
    }
    expect(bothThrewForbidden).toBe(false);
  });

  it('skips revoked teachers in worker pickup, document parsing, and scheduled tasks without deleting or starving others, and closes SSE on revocation (D5)', async () => {
    const allowedTeachers = new Set<string>(['t-ok']);
    const hasFeatureAccess = jest.fn(
      async (teacherId: string, featureKey: FeatureKey) =>
        allowedTeachers.has(teacherId) && featureKey === 'semester-reports',
    );
    const workerFeatureAccess = { hasFeatureAccess };

    const reportRevoked = {
      id: 'rep-revoked',
      teacherId: 't-revoked',
      status: 'queued',
      periodType: 'week',
      snapshot: {},
    } as unknown as SemesterReportEntity;
    const reportOk = {
      id: 'rep-ok',
      teacherId: 't-ok',
      status: 'queued',
      periodType: 'week',
      studentName: '小红',
      periodStart: new Date('2026-11-01T00:00:00Z'),
      periodEnd: new Date('2026-11-08T00:00:00Z'),
      snapshot: { scoreSummary: { records: [] }, allowedReferences: [] },
    } as unknown as SemesterReportEntity;

    const docRevoked = {
      id: 'doc-revoked',
      teacherId: 't-revoked',
      subjectId: 'sub-1',
      status: 'queued',
    } as unknown as ReportDocumentEntity;

    const reportUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    const docUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    const qb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 0 }),
      getMany: jest.fn().mockResolvedValue([]),
    };

    const fakeDataSource = {
      manager: {
        existsBy: jest.fn(async (entity: unknown) => {
          if (entity === SubjectReportSubjectEntity) return false;
          if (entity === ReportAiTeacherPermissionEntity) return true;
          return false;
        }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      },
      transaction: jest.fn(async (cb: (m: unknown) => Promise<void>) => {
        await cb({
          getRepository: () => ({
            findOne: jest.fn().mockResolvedValue(reportOk),
            save: jest.fn().mockResolvedValue(reportOk),
            create: jest.fn((v: unknown) => v),
          }),
        });
      }),
      getRepository: (target: unknown) => {
        if (target === SemesterReportEntity) {
          return {
            find: jest.fn().mockResolvedValue([reportRevoked, reportOk]),
            update: reportUpdate,
            createQueryBuilder: () => qb,
            save: jest.fn(),
          };
        }
        if (target === ReportDocumentEntity) {
          return {
            find: jest.fn().mockResolvedValue([docRevoked]),
            findOne: jest.fn().mockResolvedValue(null),
            update: docUpdate,
            createQueryBuilder: () => qb,
          };
        }
        return {
          create: jest.fn((v: unknown) => v),
          save: jest.fn(),
          delete: jest.fn(),
        };
      },
    } as unknown as DataSource;

    const worker = new SemesterReportWorker(
      fakeDataSource,
      undefined,
      workerFeatureAccess as never,
    );
    const generateSpy = jest
      .spyOn(worker as never, 'generate')
      .mockResolvedValue({ summary: 'ok' } as never);

    await (worker as unknown as { run: () => Promise<void> }).run();

    // 撤权教师的课件和报告均未被领取、未被删除、未触发解析或生成
    expect(docUpdate).not.toHaveBeenCalled();
    expect(reportUpdate).toHaveBeenCalledWith(
      { id: 'rep-ok', status: 'queued' },
      { status: 'generating' },
    );
    expect(reportUpdate).not.toHaveBeenCalledWith(
      { id: 'rep-revoked', status: 'queued' },
      expect.anything(),
    );
    expect(generateSpy).toHaveBeenCalledTimes(1);

    // 退避窗口内再次轮询不重复打 DB 校验撤权教师
    const callsBefore = hasFeatureAccess.mock.calls.filter(
      ([tid]) => tid === 't-revoked',
    ).length;
    await (worker as unknown as { run: () => Promise<void> }).run();
    const callsAfter = hasFeatureAccess.mock.calls.filter(
      ([tid]) => tid === 't-revoked',
    ).length;
    expect(callsAfter).toBe(callsBefore);

    // SSE 长连接在撤权后发送 feature_access_denied 并关闭流
    const eventsService = new ScheduledTasksEventsService();
    const sseReportsService = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-a' } as never,
      {} as never,
      eventsService,
      featureAccessService,
    );
    jest.spyOn(sseReportsService, 'listScheduledTasks').mockResolvedValue([]);

    const stream$ = sseReportsService.streamScheduledTasks('teacher-a');
    const collectedPromise = firstValueFrom(stream$.pipe(toArray()));

    setTimeout(() => {
      void featureAccessService.updateAdminTeacherAccess(
        'teacher-a',
        {
          allowedFeatureKeys: [],
          expectedVersion: teacherVersions['teacher-a']!,
        },
        'admin-1',
      );
    }, 30);

    const emitted = await collectedPromise;
    expect(emitted.at(-1)).toMatchObject({
      data: {
        type: 'feature_access_denied',
        code: FEATURE_ACCESS_DENIED_CODE,
        featureKey: 'semester-reports',
      },
    });
  });

  it('skips revoked teachers in due scheduled reports and advances recurring tasks past now without historical backfill (D5)', async () => {
    const allowedTeachers = new Set<string>(['t-ok']);
    const featureAccess = {
      hasFeatureAccess: jest.fn(
        async (tid: string, key: FeatureKey) =>
          allowedTeachers.has(tid) && key === 'semester-reports',
      ),
    };
    const pastExecuteAt = new Date(Date.now() - 21 * 86400000).toISOString();
    const scheduledRevoked = {
      id: 'sched-revoked',
      teacherId: 't-revoked',
      status: 'scheduled',
      periodStart: new Date('2026-11-01T00:00:00Z'),
      periodEnd: new Date('2026-11-08T00:00:00Z'),
      snapshot: {
        scheduledTask: {
          id: 'task-revoked',
          executeAt: pastExecuteAt,
          repeatType: 'weekly',
        },
      },
    } as unknown as SemesterReportEntity;
    const scheduledOk = {
      id: 'sched-ok',
      teacherId: 't-ok',
      status: 'scheduled',
      periodStart: new Date('2026-11-01T00:00:00Z'),
      periodEnd: new Date('2026-11-08T00:00:00Z'),
      snapshot: {
        scheduledTask: {
          id: 'task-ok',
          executeAt: pastExecuteAt,
          repeatType: 'weekly',
        },
      },
    } as unknown as SemesterReportEntity;

    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const savedNextRows: SemesterReportEntity[] = [];
    const save = jest.fn(async (rows: SemesterReportEntity[]) => {
      savedNextRows.push(...rows);
      return rows;
    });
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([scheduledRevoked, scheduledOk]),
    };
    const dataSource = {
      getRepository: () => ({
        createQueryBuilder: () => qb,
        update,
        create: (v: SemesterReportEntity) => v,
        save,
      }),
    } as unknown as DataSource;

    const worker = new SemesterReportWorker(
      dataSource,
      undefined,
      featureAccess as never,
    );
    await (
      worker as unknown as { queueDueScheduledReports: () => Promise<void> }
    ).queueDueScheduledReports();

    // 仅推进已授权教师的任务，撤权教师保持 scheduled 且不生成下轮任务
    expect(update).toHaveBeenCalledTimes(1);
    const [whereArg] = update.mock.calls[0] as [
      { id: { _value?: string[] } },
      unknown,
    ];
    expect(whereArg.id._value).toEqual(['sched-ok']);
    expect(savedNextRows).toHaveLength(1);
    expect(savedNextRows[0]?.teacherId).toBe('t-ok');
    const nextExec = new Date(
      (
        savedNextRows[0]?.snapshot?.scheduledTask as {
          executeAt: string;
        }
      ).executeAt,
    ).getTime();
    expect(nextExec).toBeGreaterThan(Date.now());
  });

  it('projects report student options strictly read-only without exposing evaluation records or reward configs (D2)', async () => {
    const classroomSave = jest.fn();
    const petSave = jest.fn();
    const classroomsRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 'c1',
          name: '一班',
          students: [
            {
              id: 'c1:s1',
              teacherId: 't-1',
              name: '小明',
              studentNo: '01',
              groupName: '一组',
              photo: 'data:image/png;base64,xxx',
            },
          ],
        },
      ]),
      save: classroomSave,
    };
    const studentProfilesRepo = {
      manager: { getRepository: () => classroomsRepo },
    };
    const petStudentsRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 't-1:c1:s1',
          logicalId: 'c1:s1',
          teacherId: 't-1',
          classId: 'c1',
          className: '一班',
          name: '小明',
          studentNo: '01',
          score: 18,
          petId: 'fox',
          petName: '小狐',
          stage: '成长期',
          level: 3,
          petHatched: true,
          completedPets: 1,
          rewardGrants: [{ id: 'secret-reward' }],
          rosterActive: true,
        },
      ]),
      save: petSave,
    };

    const reportsService = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      petStudentsRepo as never,
      {} as never,
      { teacherId: 't-1' } as never,
      studentProfilesRepo as never,
    );

    const res = await reportsService.listStudentOptions();
    expect(res).toEqual({
      students: [
        {
          id: 'c1:s1',
          name: '小明',
          studentNo: '01',
          classId: 'c1',
          className: '一班',
          score: 18,
          petId: 'fox',
          petName: '小狐',
          stage: '成长期',
          level: 3,
          petHatched: true,
          completedPets: 1,
        },
      ],
    });
    expect(res.students[0]).not.toHaveProperty('rewardGrants');
    expect(res.students[0]).not.toHaveProperty('records');
    expect(classroomSave).not.toHaveBeenCalled();
    expect(petSave).not.toHaveBeenCalled();
  });

  it('enforces 14-day report trial expiry over HTTP & SSE and turns permanent when admin saves', async () => {
    const server = app.getHttpServer();
    const auth = 'Bearer token:teacher-trial';

    // 1. 试用期内可读取试用信息并访问学期报告/学科报告
    const selfActive = await request(server)
      .get('/auth/teacher/feature-access')
      .set('Authorization', auth)
      .expect(200);
    expect(selfActive.body.allowedFeatureKeys).toContain('semester-reports');
    expect(selfActive.body.allowedFeatureKeys).toContain('subject-reports');
    expect(selfActive.body.trials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          featureKey: 'semester-reports',
          status: 'active',
        }),
        expect.objectContaining({
          featureKey: 'subject-reports',
          status: 'active',
        }),
      ]),
    );
    await request(server)
      .get('/semester-reports/reports')
      .set('Authorization', auth)
      .expect(200);

    // 2. 试用到期后：基础功能仍可访问，学期报告/学科报告自动返回 403 TRIAL_EXPIRED
    const expiredIso = new Date(Date.now() - 60_000).toISOString();
    teacherExpirations['teacher-trial'] = {
      'semester-reports': expiredIso,
      'subject-reports': expiredIso,
    };

    await request(server)
      .get('/countdown')
      .set('Authorization', auth)
      .expect(200);

    const semExpired = await request(server)
      .get('/semester-reports/reports')
      .set('Authorization', auth)
      .expect(403);
    expect(semExpired.body).toMatchObject({
      statusCode: 403,
      code: FEATURE_ACCESS_DENIED_CODE,
      reason: TRIAL_EXPIRED_REASON,
      expiredAt: expiredIso,
      message: TRIAL_EXPIRED_MESSAGE,
      featureKey: 'semester-reports',
    });

    const subExpired = await request(server)
      .get('/subject-reports/reports')
      .set('Authorization', auth)
      .expect(403);
    expect(subExpired.body).toMatchObject({
      statusCode: 403,
      code: FEATURE_ACCESS_DENIED_CODE,
      reason: TRIAL_EXPIRED_REASON,
      expiredAt: expiredIso,
      featureKey: 'subject-reports',
    });

    // SSE 连接遇到试用到期直接下发 TRIAL_EXPIRED 并结束流
    const reportsService = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-trial' } as never,
      undefined,
      new ScheduledTasksEventsService(),
      featureAccessService,
    );
    const sseEvents = await firstValueFrom(
      reportsService.streamScheduledTasks('teacher-trial').pipe(toArray()),
    );
    expect(sseEvents).toHaveLength(1);
    expect(sseEvents[0]?.data).toMatchObject({
      type: 'feature_access_denied',
      code: FEATURE_ACCESS_DENIED_CODE,
      reason: TRIAL_EXPIRED_REASON,
      expiredAt: expiredIso,
      featureKey: 'semester-reports',
    });

    // 3. 管理员保存显式配置后清空过期时间，立即恢复访问且不再自动过期
    const adminSaved = await request(server)
      .post('/admin/teachers/teacher-trial/feature-access')
      .set('Cookie', 'classroom_admin=valid-admin-cookie')
      .set('X-Admin-Request', '1')
      .send({
        allowedFeatureKeys: ['countdown', 'semester-reports'],
        expectedVersion: 1,
      })
      .expect(200);
    expect(adminSaved.body.source).toBe('explicit');
    expect(adminSaved.body.trials).toEqual([]);
    expect(adminSaved.body.version).toBe(2);

    await request(server)
      .get('/semester-reports/reports')
      .set('Authorization', auth)
      .expect(200);
  });

  it('blocks unbound legacy teachers from business routes with 403 EMAIL_BINDING_REQUIRED while allowing infra bind-email routes', async () => {
    const server = app.getHttpServer();
    const unboundAuth = 'Bearer token:teacher-unbound';

    // 业务路由全部被强制拦截
    const deniedStudents = await request(server)
      .get('/classes')
      .set('Authorization', unboundAuth)
      .expect(403);
    expect(deniedStudents.body).toMatchObject({
      statusCode: 403,
      code: 'EMAIL_BINDING_REQUIRED',
    });
    expect(serviceSpies.studentsList).not.toHaveBeenCalled();

    const deniedCountdown = await request(server)
      .get('/countdown')
      .set('Authorization', unboundAuth)
      .expect(403);
    expect(deniedCountdown.body).toMatchObject({
      statusCode: 403,
      code: 'EMAIL_BINDING_REQUIRED',
    });

    // 基础设施路由放行，允许查看资料、获取验证码、绑定邮箱与退出登录
    const me = await request(server)
      .get('/auth/teacher/me')
      .set('Authorization', unboundAuth)
      .expect(200);
    expect(me.body.emailBindingRequired).toBe(true);

    await request(server)
      .post('/auth/teacher/bind-email/send-code')
      .set('Authorization', unboundAuth)
      .send({ email: 'bound@qq.com' })
      .expect(200);

    const confirmed = await request(server)
      .post('/auth/teacher/bind-email/confirm')
      .set('Authorization', unboundAuth)
      .send({ email: 'bound@qq.com', code: '123456' })
      .expect(200);
    expect(confirmed.body.emailBindingRequired).toBe(false);

    await request(server)
      .post('/auth/teacher/logout')
      .set('Authorization', unboundAuth)
      .send({})
      .expect(201);
  });
});
