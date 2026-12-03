import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { METHOD_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { QueryFailedError } from 'typeorm';
import { AppModule } from '../app.module';
import { ADMIN_ACCESS } from '../admin/auth/admin-access';
import { AdminDatabase } from '../admin/admin.database';
import { IS_PUBLIC_ROUTE } from '../auth/public.decorator';
import { TeacherAuthDatabase } from '../teacher-auth/teacher-auth.database';
import { TeacherEntity } from '../teacher-auth/entities/teacher.entity';
import {
  FEATURE_ACCESS_CATALOG,
  FEATURE_ACCESS_DENIED_CODE,
  FEATURE_ACCESS_DENIED_MESSAGE,
  LEGACY_DEFAULT_FEATURE_KEYS,
  NEW_TEACHER_PERMANENT_FEATURE_KEYS,
  NEW_TEACHER_TRIAL_FEATURE_KEYS,
  TRIAL_EXPIRED_MESSAGE,
  TRIAL_EXPIRED_REASON,
  buildNewTeacherDefaultAccess,
  isValidFeatureKey,
} from './feature-access.catalog';
import {
  FEATURE_ACCESS_REQUIREMENT,
  TEACHER_INFRA_ROUTE,
} from './feature-access.decorator';
import { TeacherFeatureAccessEntity } from './entities/teacher-feature-access.entity';
import { FeatureAccessDatabase } from './feature-access.database';
import { FeatureAccessGuard } from './feature-access.guard';
import { FeatureAccessService } from './feature-access.service';
import type { FeatureAccessRequirement } from './feature-access.types';

describe('FeatureAccessService and storage guarantees', () => {
  function createInMemoryService() {
    const teachers = new Set<string>(['t-legacy', 't-new', 't-other']);
    const rows = new Map<string, TeacherFeatureAccessEntity>();

    const accessRepo = {
      findOne: jest.fn(async ({ where }: { where: { teacherId: string } }) =>
        rows.has(where.teacherId) ? { ...rows.get(where.teacherId)! } : null,
      ),
      create: jest.fn((value: Partial<TeacherFeatureAccessEntity>) => ({
        ...value,
      })),
      insert: jest.fn(async (entity: TeacherFeatureAccessEntity) => {
        if (rows.has(entity.teacherId)) {
          throw new QueryFailedError(
            'INSERT INTO teacher_feature_access',
            [],
            Object.assign(new Error('Duplicate entry'), {
              code: 'ER_DUP_ENTRY',
              errno: 1062,
            }),
          );
        }
        rows.set(entity.teacherId, { ...entity });
        return { identifiers: [{ teacherId: entity.teacherId }] };
      }),
      update: jest.fn(
        async (
          criteria: { teacherId: string; version: number },
          patch: Partial<TeacherFeatureAccessEntity>,
        ) => {
          const current = rows.get(criteria.teacherId);
          if (!current || current.version !== criteria.version) {
            return { affected: 0 };
          }
          rows.set(criteria.teacherId, { ...current, ...patch });
          return { affected: 1 };
        },
      ),
      manager: {
        transaction: jest.fn(
          async <T>(cb: (manager: unknown) => Promise<T>) => {
            const manager = {
              findOne: jest.fn(
                async (entity: unknown, options: { where: { id: string } }) => {
                  if (entity === TeacherEntity) {
                    return teachers.has(options.where.id)
                      ? { id: options.where.id }
                      : null;
                  }
                  return null;
                },
              ),
              getRepository: jest.fn(() => accessRepo),
            };
            return cb(manager);
          },
        ),
      },
    };

    const teacherRepo = {
      existsBy: jest.fn(async ({ id }: { id: string }) => teachers.has(id)),
    };
    const classroomRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    const database = new FeatureAccessDatabase(
      accessRepo as never,
      teacherRepo as never,
      classroomRepo as never,
    );
    const service = new FeatureAccessService(database);
    return { service, database, rows, teachers, accessRepo };
  }

  it('returns frozen legacy compatibility keys for unconfigured teachers without writing records (B1/B2)', async () => {
    const { service, rows } = createInMemoryService();
    const adminView = await service.getAdminTeacherAccess('t-legacy');
    expect(adminView).toEqual({
      teacherId: 't-legacy',
      features: FEATURE_ACCESS_CATALOG.map((item) => ({ ...item })),
      allowedFeatureKeys: [...LEGACY_DEFAULT_FEATURE_KEYS],
      source: 'legacy',
      version: 0,
      updatedAt: null,
      serverNow: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      trials: [],
    });
    expect(rows.has('t-legacy')).toBe(false);
    // 冻结集合显式独立于实时目录对象引用
    expect(Object.isFrozen(LEGACY_DEFAULT_FEATURE_KEYS)).toBe(true);
    expect(LEGACY_DEFAULT_FEATURE_KEYS).toHaveLength(11);
  });

  it('saves partial, deduped, catalog-ordered, and empty lists explicitly without falling back to legacy (A1/A2/A4)', async () => {
    const { service, rows } = createInMemoryService();
    const first = await service.updateAdminTeacherAccess(
      't-legacy',
      {
        allowedFeatureKeys: ['feedback', 'countdown', 'countdown'],
        expectedVersion: 0,
      },
      'admin-1',
    );
    expect(first.source).toBe('explicit');
    expect(first.version).toBe(1);
    expect(first.allowedFeatureKeys).toEqual(['countdown', 'feedback']);
    expect(first.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(rows.get('t-legacy')?.updatedBy).toBe('admin-1');

    // 同版本提交相同集合不重复递增版本
    const same = await service.updateAdminTeacherAccess(
      't-legacy',
      {
        allowedFeatureKeys: ['feedback', 'countdown'],
        expectedVersion: 1,
      },
      'admin-2',
    );
    expect(same.version).toBe(1);

    // 保存空列表明确禁用全部功能，不删除行、不恢复旧默认
    const empty = await service.updateAdminTeacherAccess(
      't-legacy',
      {
        allowedFeatureKeys: [],
        expectedVersion: 1,
      },
      'admin-1',
    );
    expect(empty.source).toBe('explicit');
    expect(empty.version).toBe(2);
    expect(empty.allowedFeatureKeys).toEqual([]);
    expect(rows.has('t-legacy')).toBe(true);

    // 其他教师不受影响
    const other = await service.getAdminTeacherAccess('t-other');
    expect(other.source).toBe('legacy');
    expect(other.allowedFeatureKeys).toHaveLength(11);
  });

  it('rejects unknown keys, null, wrong types, oversized arrays, extra fields, and missing teachers (A4)', async () => {
    const { service, rows } = createInMemoryService();

    const invalidBodies: unknown[] = [
      null,
      [],
      { allowedFeatureKeys: ['non-existent'], expectedVersion: 0 },
      { allowedFeatureKeys: [null], expectedVersion: 0 },
      { allowedFeatureKeys: 'countdown', expectedVersion: 0 },
      { allowedFeatureKeys: Array(65).fill('countdown'), expectedVersion: 0 },
      { allowedFeatureKeys: ['countdown'], expectedVersion: -1 },
      { allowedFeatureKeys: ['countdown'], expectedVersion: '0' },
      {
        allowedFeatureKeys: ['countdown'],
        expectedVersion: 0,
        teacherId: 't-other',
      },
      {
        allowedFeatureKeys: ['countdown'],
        expectedVersion: 0,
        updatedBy: 'spoofed-admin',
      },
      {
        allowedFeatureKeys: ['countdown'],
        expectedVersion: 0,
        version: 99,
      },
    ];

    for (const body of invalidBodies) {
      await expect(
        service.updateAdminTeacherAccess('t-legacy', body, 'admin-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(rows.size).toBe(0);

    await expect(
      service.getAdminTeacherAccess('missing-teacher'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.updateAdminTeacherAccess(
        'missing-teacher',
        { allowedFeatureKeys: [], expectedVersion: 0 },
        'admin-1',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('converts stale versions and concurrent first-save primary-key races into 409 Conflict (A5)', async () => {
    const { service, accessRepo } = createInMemoryService();
    await service.updateAdminTeacherAccess(
      't-legacy',
      { allowedFeatureKeys: ['countdown'], expectedVersion: 0 },
      'admin-1',
    );

    // 陈旧版本冲突
    await expect(
      service.updateAdminTeacherAccess(
        't-legacy',
        { allowedFeatureKeys: ['feedback'], expectedVersion: 0 },
        'admin-2',
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    // 模拟两位管理员同时看到未配置记录(expectedVersion=0)，第二位插入触发主键冲突
    accessRepo.findOne.mockResolvedValueOnce(null);
    await expect(
      service.updateAdminTeacherAccess(
        't-legacy',
        { allowedFeatureKeys: ['feedback'], expectedVersion: 0 },
        'admin-2',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('fails closed without falling back to legacy or writing [] on DB errors or corrupted JSON (B5)', async () => {
    const { service, rows, accessRepo } = createInMemoryService();

    // 1. 数据库查询异常
    accessRepo.findOne.mockRejectedValueOnce(new Error('DB connection lost'));
    await expect(service.getTeacherAccess('t-legacy')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(rows.size).toBe(0);

    // 2. 存储 JSON 损坏（非数组、未知 key 或坏 JSON 字符串）
    for (const corrupted of [
      null,
      '{bad-json',
      { countdown: true },
      ['unknown-feature'],
      [123],
    ]) {
      rows.set('t-new', {
        teacherId: 't-new',
        featureKeys: corrupted as never,
        featureExpirations: null,
        version: 1,
        updatedBy: null,
        updatedAt: new Date(),
      });
      await expect(service.getTeacherAccess('t-new')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(await service.hasFeatureAccess('t-new', 'countdown')).toBe(false);
    }

    // 3. 存储试用截止时间 JSON 损坏同样失败关闭
    for (const corruptedExp of [
      '{bad-json',
      ['semester-reports'],
      { 'unknown-feature': '2026-12-17T00:00:00.000Z' },
      { 'semester-reports': 'not-a-date' },
      { 'semester-reports': 12345 },
    ]) {
      rows.set('t-new', {
        teacherId: 't-new',
        featureKeys: [...NEW_TEACHER_PERMANENT_FEATURE_KEYS],
        featureExpirations: corruptedExp as never,
        version: 1,
        updatedBy: null,
        updatedAt: new Date(),
      });
      await expect(service.getTeacherAccess('t-new')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(await service.hasFeatureAccess('t-new', 'semester-reports')).toBe(
        false,
      );
    }
    expect(accessRepo.update).not.toHaveBeenCalled();
  });

  it('grants 9 permanent features + 14-day trial reports to new accounts, auto-disables on expiry, and turns permanent once admin saves', async () => {
    jest.useFakeTimers();
    try {
      const registeredAt = new Date('2026-12-03T08:00:00.000Z');
      jest.setSystemTime(registeredAt);
      const { service, rows } = createInMemoryService();
      const defaults = buildNewTeacherDefaultAccess(registeredAt);
      rows.set('t-new', {
        teacherId: 't-new',
        featureKeys: defaults.featureKeys,
        featureExpirations: defaults.featureExpirations,
        version: 1,
        updatedBy: null,
        updatedAt: registeredAt,
      });

      // 1. 试用期内（第 10 天）：全部 11 项可用，trials 标记 active 且含精确剩余毫秒
      jest.setSystemTime(new Date('2026-12-13T08:00:00.000Z'));
      const active = await service.getAdminTeacherAccess('t-new');
      expect(active.source).toBe('trial');
      expect(active.allowedFeatureKeys).toHaveLength(11);
      expect(active.trials).toEqual([
        {
          featureKey: 'semester-reports',
          expiresAt: '2026-12-17T08:00:00.000Z',
          status: 'active',
          remainingMs: 4 * 24 * 60 * 60 * 1000,
        },
        {
          featureKey: 'subject-reports',
          expiresAt: '2026-12-17T08:00:00.000Z',
          status: 'active',
          remainingMs: 4 * 24 * 60 * 60 * 1000,
        },
      ]);
      await expect(
        service.assertFeatureAccess('t-new', 'semester-reports'),
      ).resolves.toBeUndefined();

      // 2. 到达第 14 天整点：学期报告与学科报告自动失效，其余 9 项基础功能仍永久有效
      jest.setSystemTime(new Date('2026-12-17T08:00:00.000Z'));
      const expired = await service.getAdminTeacherAccess('t-new');
      expect(expired.source).toBe('trial');
      expect(expired.allowedFeatureKeys).toEqual([
        ...NEW_TEACHER_PERMANENT_FEATURE_KEYS,
      ]);
      expect(expired.trials).toEqual([
        {
          featureKey: 'semester-reports',
          expiresAt: '2026-12-17T08:00:00.000Z',
          status: 'expired',
          remainingMs: 0,
        },
        {
          featureKey: 'subject-reports',
          expiresAt: '2026-12-17T08:00:00.000Z',
          status: 'expired',
          remainingMs: 0,
        },
      ]);
      await expect(
        service.assertFeatureAccess('t-new', 'countdown'),
      ).resolves.toBeUndefined();
      await expect(
        service.assertFeatureAccess('t-new', 'semester-reports'),
      ).rejects.toMatchObject({
        response: {
          statusCode: 403,
          code: FEATURE_ACCESS_DENIED_CODE,
          reason: TRIAL_EXPIRED_REASON,
          expiredAt: '2026-12-17T08:00:00.000Z',
          message: TRIAL_EXPIRED_MESSAGE,
          featureKey: 'semester-reports',
        },
      });
      expect(await service.hasFeatureAccess('t-new', 'subject-reports')).toBe(
        false,
      );

      // 3. 管理员保存权限后整体转为显式配置，清空 featureExpirations（不再受 14 天自动到期限制）
      jest.setSystemTime(new Date('2026-12-10T08:00:00.000Z'));
      const saved = await service.updateAdminTeacherAccess(
        't-new',
        {
          allowedFeatureKeys: defaults.featureKeys,
          expectedVersion: 1,
        },
        'admin-1',
      );
      expect(saved.source).toBe('explicit');
      expect(saved.version).toBe(2);
      expect(saved.trials).toEqual([]);
      expect(rows.get('t-new')?.featureExpirations).toBeNull();

      // 超过 14 天后依然有效
      jest.setSystemTime(new Date('2027-01-10T08:00:00.000Z'));
      const afterMonth = await service.getTeacherAccess('t-new');
      expect(afterMonth.source).toBe('explicit');
      expect(afterMonth.allowedFeatureKeys).toContain('semester-reports');
      expect(afterMonth.allowedFeatureKeys).toContain('subject-reports');
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects unknown feature keys in assertFeatureAccess and guard default-denies undeclared routes', async () => {
    const { service } = createInMemoryService();
    await expect(
      service.assertFeatureAccess('t-legacy', 'future-undeclared-feature'),
    ).rejects.toMatchObject({
      response: {
        statusCode: 403,
        code: FEATURE_ACCESS_DENIED_CODE,
        message: FEATURE_ACCESS_DENIED_MESSAGE,
        featureKey: 'future-undeclared-feature',
      },
    });

    const guard = new FeatureAccessGuard(new Reflector(), service);
    class UndeclaredController {
      handle() {}
    }
    const ctx = {
      getHandler: () => UndeclaredController.prototype.handle,
      getClass: () => UndeclaredController,
      switchToHttp: () => ({
        getRequest: () => ({ teacher: { id: 't-legacy' } }),
      }),
    };
    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('initializes explicit empty feature access in the same transaction as teacher registration and rolls back on failure (B1)', async () => {
    const persistedTeachers: unknown[] = [];
    const persistedAccess: unknown[] = [];

    const makeDb = (failAccessInsert: boolean) => {
      const teachersRepo = {
        manager: {
          transaction: jest.fn(
            async (cb: (manager: unknown) => Promise<unknown>) => {
              const txTeachers: unknown[] = [];
              const txAccess: unknown[] = [];
              const manager = {
                getRepository: (entity: unknown) => {
                  if (entity === TeacherEntity) {
                    return {
                      create: (v: unknown) => v,
                      save: async (v: unknown) => {
                        txTeachers.push(v);
                        return v;
                      },
                    };
                  }
                  if (entity === TeacherFeatureAccessEntity) {
                    return {
                      create: (v: unknown) => v,
                      insert: async (v: unknown) => {
                        if (failAccessInsert) {
                          throw new Error('feature_access insert failed');
                        }
                        txAccess.push(v);
                        return v;
                      },
                    };
                  }
                  throw new Error('unexpected entity');
                },
              };
              const result = await cb(manager);
              persistedTeachers.push(...txTeachers);
              persistedAccess.push(...txAccess);
              return result;
            },
          ),
        },
      };
      return new TeacherAuthDatabase(teachersRepo as never, {} as never);
    };

    const teacherInput = {
      id: 'teacher-new-1',
      username: 'newteacher',
      name: '新老师',
      email: 'new@example.com',
      avatar: '',
      passwordHash: 'hash',
      passwordSalt: 'salt',
      status: 'active' as const,
      lockedAt: null,
      createdAt: '2026-12-03T08:00:00.000Z',
    };

    // 写入权限失败时事务整体回滚，不留孤立账号
    await expect(makeDb(true).saveTeacher(teacherInput)).rejects.toThrow(
      'feature_access insert failed',
    );
    expect(persistedTeachers).toHaveLength(0);
    expect(persistedAccess).toHaveLength(0);

    // 正常注册同时写入默认 9 项永久功能 + 学期报告/学科报告 14 天试用截止时间
    await makeDb(false).saveTeacher(teacherInput);
    expect(persistedTeachers).toHaveLength(1);
    expect(persistedAccess).toEqual([
      expect.objectContaining({
        teacherId: 'teacher-new-1',
        featureKeys: expect.arrayContaining([
          ...NEW_TEACHER_PERMANENT_FEATURE_KEYS,
          ...NEW_TEACHER_TRIAL_FEATURE_KEYS,
        ]),
        featureExpirations: {
          'semester-reports': '2026-12-17T08:00:00.000Z',
          'subject-reports': '2026-12-17T08:00:00.000Z',
        },
        version: 1,
        updatedBy: null,
      }),
    ]);
  });

  it('cleans teacher_feature_access when admin deletes a teacher', async () => {
    const queries: string[] = [];
    const manager = {
      findOne: jest.fn().mockResolvedValue({ id: 't-del' }),
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
      }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const teachersRepo = {
      manager: {
        transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) =>
          cb(manager),
        ),
      },
    };
    const adminDb = new AdminDatabase(
      teachersRepo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(adminDb.deleteTeacher('t-del')).resolves.toBe(true);
    expect(
      queries.some((sql) =>
        sql.includes(
          'DELETE FROM `teacher_feature_access` WHERE teacher_id = ?',
        ),
      ),
    ).toBe(true);
  });

  it('declares an explicit access boundary for every HTTP route handler registered in AppModule (E1)', () => {
    const reflector = new Reflector();
    const visitedModules = new Set<unknown>();
    const controllers = new Set<new (...args: unknown[]) => unknown>();

    const walkModule = (mod: unknown) => {
      if (!mod || visitedModules.has(mod)) return;
      visitedModules.add(mod);
      if (typeof mod === 'object' && 'module' in mod) {
        walkModule((mod as { module: unknown }).module);
        return;
      }
      if (typeof mod !== 'function') return;
      const modControllers =
        (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, mod) as Array<
          new (...args: unknown[]) => unknown
        >) ?? [];
      for (const ctrl of modControllers) controllers.add(ctrl);
      const imports =
        (Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod) as unknown[]) ?? [];
      for (const imported of imports) walkModule(imported);
    };

    walkModule(AppModule);
    expect(controllers.size).toBeGreaterThanOrEqual(15);

    const unprotected: string[] = [];
    const invalidFeatures: string[] = [];
    let inspectedRoutes = 0;

    for (const ctrl of controllers) {
      const proto = ctrl.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor') continue;
        const handler = proto[name];
        if (typeof handler !== 'function') continue;
        const httpMethod = Reflect.getMetadata(METHOD_METADATA, handler);
        if (httpMethod === undefined) continue;
        inspectedRoutes += 1;

        const targets = [handler, ctrl];
        const isAdmin = reflector.getAllAndOverride<boolean>(
          ADMIN_ACCESS,
          targets,
        );
        const isPublic = reflector.getAllAndOverride<boolean>(
          IS_PUBLIC_ROUTE,
          targets,
        );
        const isInfra = reflector.getAllAndOverride<boolean>(
          TEACHER_INFRA_ROUTE,
          targets,
        );
        const requirement =
          reflector.getAllAndOverride<FeatureAccessRequirement>(
            FEATURE_ACCESS_REQUIREMENT,
            targets,
          );

        if (isAdmin || isPublic || isInfra) continue;
        if (!requirement || !requirement.features.length) {
          unprotected.push(`${ctrl.name}.${name}`);
          continue;
        }
        for (const key of requirement.features) {
          if (!isValidFeatureKey(key)) {
            invalidFeatures.push(`${ctrl.name}.${name}:${key}`);
          }
        }
      }
    }

    expect(inspectedRoutes).toBeGreaterThan(50);
    expect(unprotected).toEqual([]);
    expect(invalidFeatures).toEqual([]);
  });
});
