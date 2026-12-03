import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connection } from 'mysql2/promise';
import {
  REVOKED_REPORT_FEATURES,
  applyRevokePlan,
  buildRevokePlan,
  parseCliOptions,
  restoreFromBackup,
  type BackupDocument,
  type TeacherAccessJoinRow,
} from './revoke-report-features';

interface InMemoryAccessRow {
  teacherId: string;
  featureKeys: string;
  featureExpirations: string | null;
  version: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

/** 用纯内存脱敏表模拟 mysql2 Connection，在隔离环境完整验证预览、落库、幂等、备份与回滚。 */
function createFakeConnection(
  teacherIds: string[],
  initialAccess: Map<string, InMemoryAccessRow>,
) {
  const accessTable = new Map<string, InMemoryAccessRow>();
  for (const [k, v] of initialAccess) {
    accessTable.set(k, { ...v });
  }

  const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
    const trimmed = sql.trim();

    if (trimmed.startsWith('INSERT INTO teacher_feature_access')) {
      const [
        teacherId,
        featureKeys,
        featureExpirations,
        version,
        updatedBy,
        updatedAt,
      ] = params as [
        string,
        string,
        string | null,
        number,
        string | null,
        Date,
      ];
      accessTable.set(teacherId, {
        teacherId,
        featureKeys,
        featureExpirations,
        version,
        updatedBy,
        updatedAt:
          updatedAt instanceof Date
            ? updatedAt.toISOString().slice(0, 19).replace('T', ' ')
            : String(updatedAt),
      });
      return [{ affectedRows: 1 }];
    }

    if (trimmed.startsWith('UPDATE teacher_feature_access')) {
      const [
        featureKeys,
        featureExpirations,
        nextVersion,
        updatedBy,
        updatedAt,
        teacherId,
        expectedVersion,
      ] = params as [
        string,
        string | null,
        number,
        string | null,
        Date | string | null,
        string,
        number,
      ];
      const existing = accessTable.get(teacherId);
      if (!existing || existing.version !== expectedVersion) {
        return [{ affectedRows: 0 }];
      }
      accessTable.set(teacherId, {
        teacherId,
        featureKeys,
        featureExpirations,
        version: nextVersion,
        updatedBy,
        updatedAt:
          updatedAt instanceof Date
            ? updatedAt.toISOString().slice(0, 19).replace('T', ' ')
            : (updatedAt ?? null),
      });
      return [{ affectedRows: 1 }];
    }

    if (trimmed.startsWith('DELETE FROM teacher_feature_access')) {
      const [teacherId, expectedVersion] = params as [string, number];
      const existing = accessTable.get(teacherId);
      if (!existing || existing.version !== expectedVersion) {
        return [{ affectedRows: 0 }];
      }
      accessTable.delete(teacherId);
      return [{ affectedRows: 1 }];
    }

    if (trimmed.startsWith('SELECT teacher_id AS teacherId')) {
      const ids = params as string[];
      const rows = ids
        .map((id) => accessTable.get(id))
        .filter((row): row is InMemoryAccessRow => Boolean(row))
        .map((row) => ({ ...row }));
      return [rows];
    }

    throw new Error(`未处理的测试 SQL: ${trimmed}`);
  });

  const snapshotJoinRows = (): TeacherAccessJoinRow[] =>
    teacherIds.map((teacherId) => {
      const row = accessTable.get(teacherId);
      return row
        ? {
            teacherId,
            hasAccessRow: true,
            featureKeys: row.featureKeys,
            featureExpirations: row.featureExpirations,
            version: row.version,
            updatedBy: row.updatedBy,
            updatedAt: row.updatedAt,
          }
        : {
            teacherId,
            hasAccessRow: false,
            featureKeys: null,
            featureExpirations: null,
            version: null,
            updatedBy: null,
            updatedAt: null,
          };
    });

  return {
    connection: { execute } as unknown as Connection,
    accessTable,
    snapshotJoinRows,
  };
}

describe('revoke-report-features standalone production data script', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'revoke-report-features-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates CLI flags strictly for target, scope, apply+backup pairing and restore mutual exclusion', () => {
    expect(() => parseCliOptions([])).toThrow('--target');
    expect(() => parseCliOptions(['--target', '127.0.0.1:3306/db'])).toThrow(
      '数据范围',
    );
    expect(() =>
      parseCliOptions([
        '--target',
        '127.0.0.1:3306/db',
        '--scope',
        'all',
        '--apply',
        'abc',
      ]),
    ).toThrow('--backup');
    expect(() =>
      parseCliOptions([
        '--target',
        '127.0.0.1:3306/db',
        '--scope',
        'all',
        '--apply',
        'abc',
        '--backup',
        '/tmp/b.json',
        '--restore',
        '/tmp/b.json',
      ]),
    ).toThrow('不能与');
    expect(() =>
      parseCliOptions([
        '--target',
        '127.0.0.1:3306/db',
        '--teacher-ids',
        'bad id!',
      ]),
    ).toThrow('非法教师 ID');

    expect(
      parseCliOptions([
        '--target',
        'mysql:3306/classroom_toolkit',
        '--scope',
        'all',
        '--exclude-teacher-ids',
        't-vip-2,t-vip-1',
      ]),
    ).toEqual({
      target: 'mysql:3306/classroom_toolkit',
      scope: { mode: 'all', excludeTeacherIds: ['t-vip-1', 't-vip-2'] },
      apply: undefined,
      backup: undefined,
      restore: undefined,
    });
  });

  it('previews, backs up, applies idempotently, and restores all teacher states cleanly', async () => {
    const teacherIds = [
      't-legacy',
      't-trial',
      't-explicit-has-report',
      't-explicit-no-report',
    ];
    const initialAccess = new Map<string, InMemoryAccessRow>([
      [
        't-trial',
        {
          teacherId: 't-trial',
          featureKeys: JSON.stringify([
            'countdown',
            'random-picker',
            'students',
            'task-stats',
            'seating-chart',
            'pet-points',
            'gacha-machine',
            'sticky-notes',
            'semester-reports',
            'subject-reports',
            'feedback',
          ]),
          featureExpirations: JSON.stringify({
            'semester-reports': '2026-12-17T00:00:00.000Z',
            'subject-reports': '2026-12-17T00:00:00.000Z',
          }),
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-03 10:00:00',
        },
      ],
      [
        't-explicit-has-report',
        {
          teacherId: 't-explicit-has-report',
          featureKeys: JSON.stringify([
            'countdown',
            'semester-reports',
            'feedback',
          ]),
          featureExpirations: null,
          version: 3,
          updatedBy: 'admin-1',
          updatedAt: '2026-12-03 11:00:00',
        },
      ],
      [
        't-explicit-no-report',
        {
          teacherId: 't-explicit-no-report',
          featureKeys: JSON.stringify(['countdown', 'pet-points']),
          featureExpirations: null,
          version: 2,
          updatedBy: 'admin-1',
          updatedAt: '2026-12-03 12:00:00',
        },
      ],
    ]);

    const { connection, accessTable, snapshotJoinRows } = createFakeConnection(
      teacherIds,
      initialAccess,
    );
    const identity = {
      target: 'mysql:3306/classroom_toolkit',
      serverId: 'server-uuid-isolated-1',
      scope: { mode: 'all' as const, excludeTeacherIds: [] },
      revokedFeatures: REVOKED_REPORT_FEATURES,
    };

    // 1. 预览统计
    const plan = buildRevokePlan(snapshotJoinRows(), identity);
    expect(plan.totalTeachers).toBe(4);
    expect(plan.toInsertCount).toBe(1);
    expect(plan.toUpdateCount).toBe(2);
    expect(plan.unchangedCount).toBe(1);
    expect(plan.affectedCount).toBe(3);

    // 2. 指纹不匹配拒绝写入且不生成备份文件
    const backupPath = join(tempDir, 'revoke-backup.json');
    await expect(
      applyRevokePlan({
        connection,
        plan,
        expectedFingerprint: 'wrong-fingerprint',
        backupPath,
      }),
    ).rejects.toThrow('预览指纹已变化');
    expect(existsSync(backupPath)).toBe(false);

    // 3. 正确指纹落库并生成 0o600 备份文件
    const applied = await applyRevokePlan({
      connection,
      plan,
      expectedFingerprint: plan.fingerprint,
      backupPath,
      now: new Date('2026-12-03T14:00:00.000Z'),
    });
    expect(applied).toEqual({
      insertedCount: 1,
      updatedCount: 2,
      backupPath,
    });
    expect(existsSync(backupPath)).toBe(true);
    expect(statSync(backupPath).mode & 0o777).toBe(0o600);

    // 验证所有账号均不再拥有 semester-reports 与 subject-reports，且其余功能保留
    const legacyAfter = JSON.parse(
      accessTable.get('t-legacy')!.featureKeys,
    ) as string[];
    expect(legacyAfter).toHaveLength(9);
    expect(legacyAfter).not.toContain('semester-reports');
    expect(legacyAfter).not.toContain('subject-reports');
    expect(accessTable.get('t-legacy')!.featureExpirations).toBeNull();
    expect(accessTable.get('t-legacy')!.version).toBe(1);

    const trialAfter = accessTable.get('t-trial')!;
    expect(JSON.parse(trialAfter.featureKeys)).not.toContain(
      'semester-reports',
    );
    expect(JSON.parse(trialAfter.featureKeys)).not.toContain('subject-reports');
    expect(trialAfter.featureExpirations).toBeNull();
    expect(trialAfter.version).toBe(2);

    const explicitAfter = accessTable.get('t-explicit-has-report')!;
    expect(JSON.parse(explicitAfter.featureKeys)).toEqual([
      'countdown',
      'feedback',
    ]);
    expect(explicitAfter.version).toBe(4);

    // 未受影响账号版本号不变
    expect(accessTable.get('t-explicit-no-report')!.version).toBe(2);

    // 4. 重复运行严格幂等：affectedCount = 0，不修改数据库
    const secondPlan = buildRevokePlan(snapshotJoinRows(), identity);
    expect(secondPlan.affectedCount).toBe(0);
    expect(secondPlan.unchangedCount).toBe(4);
    const backupPath2 = join(tempDir, 'revoke-backup-2.json');
    const secondApplied = await applyRevokePlan({
      connection,
      plan: secondPlan,
      expectedFingerprint: secondPlan.fingerprint,
      backupPath: backupPath2,
    });
    expect(secondApplied.insertedCount).toBe(0);
    expect(secondApplied.updatedCount).toBe(0);
    expect(existsSync(backupPath2)).toBe(false);

    // 5. 按备份文件完整回滚，恢复旧账号无记录状态与原试用/显式配置
    const backupDoc = JSON.parse(
      readFileSync(backupPath, 'utf8'),
    ) as BackupDocument;
    const restored = await restoreFromBackup({
      connection,
      backup: backupDoc,
      expectedTarget: identity.target,
      expectedServerId: identity.serverId,
    });
    expect(restored).toEqual({ restoredCount: 3, alreadyRestoredCount: 0 });
    expect(accessTable.has('t-legacy')).toBe(false);
    expect(accessTable.get('t-trial')!.version).toBe(1);
    expect(JSON.parse(accessTable.get('t-trial')!.featureExpirations!)).toEqual(
      {
        'semester-reports': '2026-12-17T00:00:00.000Z',
        'subject-reports': '2026-12-17T00:00:00.000Z',
      },
    );
    expect(accessTable.get('t-explicit-has-report')!.version).toBe(3);
    expect(accessTable.get('t-explicit-has-report')!.updatedBy).toBe('admin-1');

    // 6. 重复执行回滚同样幂等
    const restoredAgain = await restoreFromBackup({
      connection,
      backup: backupDoc,
      expectedTarget: identity.target,
      expectedServerId: identity.serverId,
    });
    expect(restoredAgain).toEqual({
      restoredCount: 0,
      alreadyRestoredCount: 3,
    });
  });

  it('refuses rollback when target environment mismatches or an admin edited a row after apply', async () => {
    const teacherIds = ['t-1'];
    const { connection, accessTable, snapshotJoinRows } = createFakeConnection(
      teacherIds,
      new Map(),
    );
    const identity = {
      target: 'mysql:3306/classroom_toolkit',
      serverId: 'server-a',
      scope: { mode: 'all' as const, excludeTeacherIds: [] },
      revokedFeatures: REVOKED_REPORT_FEATURES,
    };
    const plan = buildRevokePlan(snapshotJoinRows(), identity);
    const backupPath = join(tempDir, 'backup-conflict.json');
    await applyRevokePlan({
      connection,
      plan,
      expectedFingerprint: plan.fingerprint,
      backupPath,
    });
    const backupDoc = JSON.parse(
      readFileSync(backupPath, 'utf8'),
    ) as BackupDocument;

    // 环境不匹配直接拒绝
    await expect(
      restoreFromBackup({
        connection,
        backup: backupDoc,
        expectedTarget: 'other-host:3306/classroom_toolkit',
        expectedServerId: 'server-a',
      }),
    ).rejects.toThrow('备份环境不匹配');

    // 模拟管理员在脚本执行后手动为该教师重新开通了学期报告
    accessTable.set('t-1', {
      ...accessTable.get('t-1')!,
      featureKeys: JSON.stringify(['countdown', 'semester-reports']),
      version: 2,
      updatedBy: 'admin-2',
    });
    await expect(
      restoreFromBackup({
        connection,
        backup: backupDoc,
        expectedTarget: identity.target,
        expectedServerId: identity.serverId,
      }),
    ).rejects.toThrow('已被其他操作修改');
  });

  it('fails fast when stored feature_keys JSON is corrupted', () => {
    expect(() =>
      buildRevokePlan(
        [
          {
            teacherId: 't-corrupt',
            hasAccessRow: true,
            featureKeys: '{not-valid-json',
            featureExpirations: null,
            version: 1,
            updatedBy: null,
            updatedAt: null,
          },
        ],
        {
          target: 'mysql:3306/classroom_toolkit',
          serverId: 'server-a',
          scope: { mode: 'all', excludeTeacherIds: [] },
          revokedFeatures: REVOKED_REPORT_FEATURES,
        },
      ),
    ).toThrow('JSON 损坏');
  });
});
