import '../../common/load-env';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import {
  createConnection,
  type Connection,
  type ResultSetHeader,
  type RowDataPacket,
} from 'mysql2/promise';
import {
  LEGACY_DEFAULT_FEATURE_KEYS,
  isValidFeatureKey,
  sortAndDedupeFeatureKeys,
  type FeatureKey,
} from '../../feature-access/feature-access.catalog';

export const REVOKED_REPORT_FEATURES: readonly FeatureKey[] = Object.freeze([
  'semester-reports',
  'subject-reports',
]);
const REVOKED_FEATURE_SET = new Set<string>(REVOKED_REPORT_FEATURES);
const SCRIPT_AUDIT_ACTOR = 'script:revoke-report-features';

export type ScopeSpec =
  | { mode: 'all'; excludeTeacherIds: string[] }
  | { mode: 'selected'; teacherIds: string[] };

export interface StoredAccessSnapshot {
  featureKeys: FeatureKey[];
  featureExpirations: Record<string, string> | null;
  version: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface PlannedTeacherChange {
  teacherId: string;
  action: 'insert' | 'update';
  before: StoredAccessSnapshot | null;
  after: {
    featureKeys: FeatureKey[];
    featureExpirations: Record<string, string> | null;
    version: number;
  };
}

export interface RevokePlan {
  identity: {
    target: string;
    serverId: string;
    scope: ScopeSpec;
    revokedFeatures: readonly FeatureKey[];
  };
  totalTeachers: number;
  toInsertCount: number;
  toUpdateCount: number;
  unchangedCount: number;
  affectedCount: number;
  beforeHash: string;
  afterHash: string;
  fingerprint: string;
  changes: PlannedTeacherChange[];
}

export interface BackupDocument {
  schemaVersion: 1;
  createdAt: string;
  identity: RevokePlan['identity'];
  beforeHash: string;
  afterHash: string;
  fingerprint: string;
  changes: PlannedTeacherChange[];
}

export interface TeacherAccessJoinRow {
  teacherId: string;
  hasAccessRow: boolean;
  featureKeys: unknown;
  featureExpirations: unknown;
  version: number | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface CliOptions {
  target: string;
  scope: ScopeSpec;
  apply?: string;
  backup?: string;
  restore?: string;
}

function isValidTeacherId(value: string): boolean {
  return /^[a-zA-Z0-9:_-]{1,64}$/.test(value);
}

function parseIdListOption(
  raw: string | undefined,
  flagName: string,
): string[] {
  if (!raw) return [];
  const list = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!list.length) {
    throw new Error(`${flagName} 不能为空`);
  }
  const unique = [...new Set(list)].sort();
  if (unique.length > 5000) {
    throw new Error(`${flagName} 数量超出上限（最多 5000 个）`);
  }
  for (const id of unique) {
    if (!isValidTeacherId(id)) {
      throw new Error(`${flagName} 包含非法教师 ID：${id}`);
    }
  }
  return unique;
}

/** 严格解析并校验命令行参数，未传 --apply 时强制处于只读预览模式。 */
export function parseCliOptions(argv: string[]): CliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: 'string' },
      scope: { type: 'string' },
      'teacher-ids': { type: 'string' },
      'exclude-teacher-ids': { type: 'string' },
      apply: { type: 'string' },
      backup: { type: 'string' },
      restore: { type: 'string' },
    },
  });

  const target = values.target?.trim() ?? '';
  if (!target) {
    throw new Error(
      '必须显式指定目标环境：--target host:port/database（需与当前 MySQL 连接配置完全一致）',
    );
  }
  const apply = values.apply?.trim() || undefined;
  const backup = values.backup?.trim() || undefined;
  const restore = values.restore?.trim() || undefined;

  if (restore && (apply || backup)) {
    throw new Error('--restore 回滚模式不能与 --apply / --backup 同时使用');
  }
  if (Boolean(apply) !== Boolean(backup)) {
    throw new Error(
      '执行写入必须同时提供 --apply <预览指纹> 与 --backup <新备份文件路径>',
    );
  }

  const teacherIds = parseIdListOption(values['teacher-ids'], '--teacher-ids');
  const excludeTeacherIds = parseIdListOption(
    values['exclude-teacher-ids'],
    '--exclude-teacher-ids',
  );
  const scopeRaw = values.scope?.trim();

  if (teacherIds.length > 0 && excludeTeacherIds.length > 0) {
    throw new Error('--teacher-ids 与 --exclude-teacher-ids 不能同时指定');
  }
  if (scopeRaw && scopeRaw !== 'all' && scopeRaw !== 'selected') {
    throw new Error('--scope 仅支持 all 或 selected');
  }
  if (scopeRaw === 'selected' && !teacherIds.length) {
    throw new Error('--scope selected 时必须提供 --teacher-ids');
  }
  if (scopeRaw === 'all' && teacherIds.length > 0) {
    throw new Error('--scope all 不能与 --teacher-ids 同时使用');
  }
  if (!restore && !scopeRaw && !teacherIds.length) {
    throw new Error(
      '必须显式声明数据范围：全量账号请传 --scope all，指定账号请传 --teacher-ids id1,id2',
    );
  }

  const scope: ScopeSpec =
    teacherIds.length > 0
      ? { mode: 'selected', teacherIds }
      : { mode: 'all', excludeTeacherIds };

  return { target, scope, apply, backup, restore };
}

function parseJsonColumn(raw: unknown): unknown {
  if (typeof raw === 'string') {
    return JSON.parse(raw);
  }
  return raw;
}

/** 严格解析已存储的 feature_keys；遇到损坏数据立即报错阻止误覆盖。 */
function parseStoredFeatureKeys(raw: unknown, teacherId: string): FeatureKey[] {
  let value: unknown;
  try {
    value = parseJsonColumn(raw);
  } catch {
    throw new Error(`教师 [${teacherId}] 的 feature_keys JSON 损坏，停止执行`);
  }
  if (!Array.isArray(value)) {
    throw new Error(`教师 [${teacherId}] 的 feature_keys 不是数组，停止执行`);
  }
  const valid: FeatureKey[] = [];
  for (const item of value) {
    if (!isValidFeatureKey(item)) {
      throw new Error(
        `教师 [${teacherId}] 包含未知功能标识 ${String(item)}，停止执行`,
      );
    }
    valid.push(item);
  }
  return sortAndDedupeFeatureKeys(valid);
}

/** 严格解析已存储的 feature_expirations；确保键顺序稳定便于哈希与幂等比较。 */
function parseStoredExpirations(
  raw: unknown,
  teacherId: string,
): Record<string, string> | null {
  if (raw === null || raw === undefined) return null;
  let value: unknown;
  try {
    value = parseJsonColumn(raw);
  } catch {
    throw new Error(
      `教师 [${teacherId}] 的 feature_expirations JSON 损坏，停止执行`,
    );
  }
  if (typeof value !== 'object' || Array.isArray(value) || value === null) {
    throw new Error(
      `教师 [${teacherId}] 的 feature_expirations 不是对象，停止执行`,
    );
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  if (!entries.length) return null;
  const result: Record<string, string> = {};
  for (const [key, expiresAt] of entries) {
    if (
      !isValidFeatureKey(key) ||
      typeof expiresAt !== 'string' ||
      Number.isNaN(Date.parse(expiresAt))
    ) {
      throw new Error(
        `教师 [${teacherId}] 的 feature_expirations 项无效 [${key}]，停止执行`,
      );
    }
    result[key] = expiresAt;
  }
  return result;
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** 纯计算变更计划与确定性指纹，供预览、安全写入校验与单元测试共用。 */
export function buildRevokePlan(
  rows: TeacherAccessJoinRow[],
  identity: RevokePlan['identity'],
): RevokePlan {
  const sortedRows = [...rows].sort((a, b) =>
    a.teacherId.localeCompare(b.teacherId),
  );
  const legacyRemainingKeys = sortAndDedupeFeatureKeys(
    LEGACY_DEFAULT_FEATURE_KEYS.filter((key) => !REVOKED_FEATURE_SET.has(key)),
  );

  const changes: PlannedTeacherChange[] = [];
  let toInsertCount = 0;
  let toUpdateCount = 0;
  let unchangedCount = 0;

  for (const row of sortedRows) {
    if (!row.hasAccessRow) {
      // 尚未写入 teacher_feature_access 的历史旧账号原按 11 项兼容放行；
      // 显式写入去除学期报告、学科报告后的 9 项基础功能，保持其余功能不受影响。
      toInsertCount += 1;
      changes.push({
        teacherId: row.teacherId,
        action: 'insert',
        before: null,
        after: {
          featureKeys: [...legacyRemainingKeys],
          featureExpirations: null,
          version: 1,
        },
      });
      continue;
    }

    if (
      typeof row.version !== 'number' ||
      !Number.isInteger(row.version) ||
      row.version < 1
    ) {
      throw new Error(
        `教师 [${row.teacherId}] 的权限版本号无效（version=${String(row.version)}），停止执行`,
      );
    }

    const beforeKeys = parseStoredFeatureKeys(row.featureKeys, row.teacherId);
    const beforeExpirations = parseStoredExpirations(
      row.featureExpirations,
      row.teacherId,
    );

    const nextKeys = sortAndDedupeFeatureKeys(
      beforeKeys.filter((key) => !REVOKED_FEATURE_SET.has(key)),
    );

    let nextExpirations: Record<string, string> | null = null;
    if (beforeExpirations) {
      const remainingEntries = Object.entries(beforeExpirations).filter(
        ([key]) => !REVOKED_FEATURE_SET.has(key),
      );
      if (remainingEntries.length > 0) {
        nextExpirations = Object.fromEntries(remainingEntries);
      }
    }

    const keysChanged = !isDeepStrictEqual(beforeKeys, nextKeys);
    const expirationsChanged = !isDeepStrictEqual(
      beforeExpirations,
      nextExpirations,
    );
    if (!keysChanged && !expirationsChanged) {
      unchangedCount += 1;
      continue;
    }

    toUpdateCount += 1;
    changes.push({
      teacherId: row.teacherId,
      action: 'update',
      before: {
        featureKeys: beforeKeys,
        featureExpirations: beforeExpirations,
        version: row.version,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt,
      },
      after: {
        featureKeys: nextKeys,
        featureExpirations: nextExpirations,
        version: row.version + 1,
      },
    });
  }

  const beforeHash = sha256(
    changes.map(({ teacherId, before }) => ({ teacherId, before })),
  );
  const afterHash = sha256(
    changes.map(({ teacherId, after }) => ({ teacherId, after })),
  );
  const fingerprint = sha256({
    identity,
    beforeHash,
    afterHash,
  });

  return {
    identity,
    totalTeachers: sortedRows.length,
    toInsertCount,
    toUpdateCount,
    unchangedCount,
    affectedCount: changes.length,
    beforeHash,
    afterHash,
    fingerprint,
    changes,
  };
}

/** 校验前置迁移表与列是否就绪，防止在未执行结构迁移的库上运行。 */
async function assertPreconditions(
  connection: Connection,
  database: string,
): Promise<void> {
  const [tables] = await connection.execute<
    (RowDataPacket & { tableName: string })[]
  >(
    `SELECT TABLE_NAME AS tableName
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME IN ('teacher_auth_teachers', 'teacher_feature_access')`,
    [database],
  );
  const tableSet = new Set(tables.map((row) => row.tableName));
  if (!tableSet.has('teacher_auth_teachers')) {
    throw new Error('前置校验失败：缺少 teacher_auth_teachers 表');
  }
  if (!tableSet.has('teacher_feature_access')) {
    throw new Error(
      '前置校验失败：缺少 teacher_feature_access 表，请先执行结构迁移 migration:run',
    );
  }

  const [columns] = await connection.execute<
    (RowDataPacket & { columnName: string })[]
  >(
    `SELECT COLUMN_NAME AS columnName
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ?
        AND TABLE_NAME = 'teacher_feature_access'
        AND COLUMN_NAME = 'feature_expirations'`,
    [database],
  );
  if (!columns.length) {
    throw new Error(
      '前置校验失败：teacher_feature_access 缺少 feature_expirations 列，请先执行结构迁移 migration:run',
    );
  }
}

async function queryScopedTeacherAccess(
  connection: Connection,
  scope: ScopeSpec,
  lock: boolean,
): Promise<TeacherAccessJoinRow[]> {
  let whereSql = '';
  const params: string[] = [];
  if (scope.mode === 'selected') {
    const placeholders = scope.teacherIds.map(() => '?').join(', ');
    whereSql = `WHERE t.id IN (${placeholders})`;
    params.push(...scope.teacherIds);
  } else if (scope.excludeTeacherIds.length > 0) {
    const placeholders = scope.excludeTeacherIds.map(() => '?').join(', ');
    whereSql = `WHERE t.id NOT IN (${placeholders})`;
    params.push(...scope.excludeTeacherIds);
  }

  const [rows] = await connection.execute<
    (RowDataPacket & {
      teacherId: string;
      accessTeacherId: string | null;
      featureKeys: unknown;
      featureExpirations: unknown;
      version: number | null;
      updatedBy: string | null;
      updatedAt: string | null;
    })[]
  >(
    `SELECT t.id AS teacherId,
            a.teacher_id AS accessTeacherId,
            a.feature_keys AS featureKeys,
            a.feature_expirations AS featureExpirations,
            a.version AS version,
            a.updated_by AS updatedBy,
            DATE_FORMAT(a.updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
       FROM teacher_auth_teachers t
       LEFT JOIN teacher_feature_access a ON a.teacher_id = t.id
       ${whereSql}
      ORDER BY t.id ASC ${lock ? 'FOR UPDATE' : ''}`,
    params,
  );

  if (scope.mode === 'selected') {
    const found = new Set(rows.map((r) => r.teacherId));
    const missing = scope.teacherIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(`指定的教师 ID 不存在：${missing.join(', ')}`);
    }
  }

  return rows.map((row) => ({
    teacherId: row.teacherId,
    hasAccessRow: row.accessTeacherId !== null,
    featureKeys: row.featureKeys,
    featureExpirations: row.featureExpirations,
    version: row.version === null ? null : Number(row.version),
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  }));
}

/** 对预览计划执行原子落库，并先行写入不可覆盖的 JSON 备份文件。 */
export async function applyRevokePlan(options: {
  connection: Connection;
  plan: RevokePlan;
  expectedFingerprint: string;
  backupPath: string;
  now?: Date;
}): Promise<{
  insertedCount: number;
  updatedCount: number;
  backupPath: string;
}> {
  const { connection, plan, expectedFingerprint, backupPath } = options;
  if (expectedFingerprint !== plan.fingerprint) {
    throw new Error(
      `预览指纹已变化（期望=${expectedFingerprint}，当前=${plan.fingerprint}），说明期间数据已变更，请重新预览确认后再执行`,
    );
  }

  if (plan.affectedCount === 0) {
    return { insertedCount: 0, updatedCount: 0, backupPath };
  }

  const backupDoc: BackupDocument = {
    schemaVersion: 1,
    createdAt: (options.now ?? new Date()).toISOString(),
    identity: plan.identity,
    beforeHash: plan.beforeHash,
    afterHash: plan.afterHash,
    fingerprint: plan.fingerprint,
    changes: plan.changes,
  };
  // 先落盘备份再写库；flag='wx' 防止覆盖已有备份，0o600 限制文件权限。
  writeFileSync(backupPath, `${JSON.stringify(backupDoc, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });

  const now = options.now ?? new Date();
  let insertedCount = 0;
  let updatedCount = 0;

  for (const change of plan.changes) {
    if (change.action === 'insert') {
      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO teacher_feature_access
          (teacher_id, feature_keys, feature_expirations, version, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          change.teacherId,
          JSON.stringify(change.after.featureKeys),
          null,
          change.after.version,
          SCRIPT_AUDIT_ACTOR,
          now,
        ],
      );
      if (result.affectedRows !== 1) {
        throw new Error(`插入教师 [${change.teacherId}] 权限记录影响行数异常`);
      }
      insertedCount += 1;
    } else {
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE teacher_feature_access
            SET feature_keys = ?,
                feature_expirations = ?,
                version = ?,
                updated_by = ?,
                updated_at = ?
          WHERE teacher_id = ? AND version = ?`,
        [
          JSON.stringify(change.after.featureKeys),
          change.after.featureExpirations
            ? JSON.stringify(change.after.featureExpirations)
            : null,
          change.after.version,
          SCRIPT_AUDIT_ACTOR,
          now,
          change.teacherId,
          change.before!.version,
        ],
      );
      if (result.affectedRows !== 1) {
        throw new Error(
          `更新教师 [${change.teacherId}] 权限记录失败（可能发生并发修改），事务已终止`,
        );
      }
      updatedCount += 1;
    }
  }

  return { insertedCount, updatedCount, backupPath };
}

/** 按备份文件安全回滚，具备幂等性并在检测到期间被人工修改时保护性中止。 */
export async function restoreFromBackup(options: {
  connection: Connection;
  backup: BackupDocument;
  expectedTarget: string;
  expectedServerId: string;
}): Promise<{ restoredCount: number; alreadyRestoredCount: number }> {
  const { connection, backup, expectedTarget, expectedServerId } = options;
  if (
    backup?.schemaVersion !== 1 ||
    !backup.identity ||
    !Array.isArray(backup.changes)
  ) {
    throw new Error('备份文件格式无效');
  }
  if (
    backup.identity.target !== expectedTarget ||
    backup.identity.serverId !== expectedServerId
  ) {
    throw new Error(
      `备份环境不匹配（备份=${backup.identity.target}/${backup.identity.serverId}，当前=${expectedTarget}/${expectedServerId}）`,
    );
  }
  const recomputedBeforeHash = sha256(
    backup.changes.map(({ teacherId, before }) => ({ teacherId, before })),
  );
  if (recomputedBeforeHash !== backup.beforeHash) {
    throw new Error('备份文件完整性校验失败（beforeHash 不匹配）');
  }

  if (backup.changes.length === 0) {
    return { restoredCount: 0, alreadyRestoredCount: 0 };
  }

  const teacherIds = backup.changes.map((c) => c.teacherId);
  const placeholders = teacherIds.map(() => '?').join(', ');
  const [currentRows] = await connection.execute<
    (RowDataPacket & {
      teacherId: string;
      featureKeys: unknown;
      featureExpirations: unknown;
      version: number;
      updatedBy: string | null;
      updatedAt: string | null;
    })[]
  >(
    `SELECT teacher_id AS teacherId,
            feature_keys AS featureKeys,
            feature_expirations AS featureExpirations,
            version AS version,
            updated_by AS updatedBy,
            DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
       FROM teacher_feature_access
      WHERE teacher_id IN (${placeholders})
      FOR UPDATE`,
    teacherIds,
  );
  const currentMap = new Map(currentRows.map((row) => [row.teacherId, row]));

  const conflicts: string[] = [];
  let restoredCount = 0;
  let alreadyRestoredCount = 0;

  for (const change of backup.changes) {
    const current = currentMap.get(change.teacherId);
    if (change.before === null) {
      if (!current) {
        alreadyRestoredCount += 1;
        continue;
      }
      const currentKeys = parseStoredFeatureKeys(
        current.featureKeys,
        change.teacherId,
      );
      const currentExpirations = parseStoredExpirations(
        current.featureExpirations,
        change.teacherId,
      );
      const matchesAfter =
        Number(current.version) === change.after.version &&
        isDeepStrictEqual(currentKeys, change.after.featureKeys) &&
        isDeepStrictEqual(currentExpirations, change.after.featureExpirations);
      if (!matchesAfter) {
        conflicts.push(change.teacherId);
        continue;
      }
      await connection.execute(
        'DELETE FROM teacher_feature_access WHERE teacher_id = ? AND version = ?',
        [change.teacherId, change.after.version],
      );
      restoredCount += 1;
    } else {
      if (!current) {
        conflicts.push(change.teacherId);
        continue;
      }
      const currentKeys = parseStoredFeatureKeys(
        current.featureKeys,
        change.teacherId,
      );
      const currentExpirations = parseStoredExpirations(
        current.featureExpirations,
        change.teacherId,
      );
      const matchesBefore =
        Number(current.version) === change.before.version &&
        isDeepStrictEqual(currentKeys, change.before.featureKeys) &&
        isDeepStrictEqual(currentExpirations, change.before.featureExpirations);
      if (matchesBefore) {
        alreadyRestoredCount += 1;
        continue;
      }
      const matchesAfter =
        Number(current.version) === change.after.version &&
        isDeepStrictEqual(currentKeys, change.after.featureKeys) &&
        isDeepStrictEqual(currentExpirations, change.after.featureExpirations);
      if (!matchesAfter) {
        conflicts.push(change.teacherId);
        continue;
      }
      await connection.execute(
        `UPDATE teacher_feature_access
            SET feature_keys = ?,
                feature_expirations = ?,
                version = ?,
                updated_by = ?,
                updated_at = ?
          WHERE teacher_id = ? AND version = ?`,
        [
          JSON.stringify(change.before.featureKeys),
          change.before.featureExpirations
            ? JSON.stringify(change.before.featureExpirations)
            : null,
          change.before.version,
          change.before.updatedBy,
          change.before.updatedAt,
          change.teacherId,
          change.after.version,
        ],
      );
      restoredCount += 1;
    }
  }

  if (conflicts.length > 0) {
    throw new Error(
      `以下教师权限在脚本执行后已被其他操作修改，为防误覆盖已中止回滚：${conflicts.join(', ')}`,
    );
  }

  return { restoredCount, alreadyRestoredCount };
}

async function main() {
  const cli = parseCliOptions(process.argv.slice(2));
  const host = process.env.MYSQL_HOST?.trim() || '';
  const port = process.env.MYSQL_PORT?.trim() || '3306';
  const database = process.env.MYSQL_DATABASE?.trim() || '';
  const user = process.env.MYSQL_USER?.trim() || '';
  const password = process.env.MYSQL_PASSWORD ?? '';

  if (!host || !database || !user) {
    throw new Error(
      '缺少 MySQL 连接环境变量（MYSQL_HOST / MYSQL_DATABASE / MYSQL_USER）',
    );
  }
  const actualTarget = `${host}:${port}/${database}`;
  if (cli.target !== actualTarget) {
    throw new Error(
      `目标环境不匹配：--target=${cli.target}，但当前环境连接配置为 ${actualTarget}`,
    );
  }

  const connection = await createConnection({
    host,
    port: Number(port),
    database,
    user,
    password,
    charset: 'utf8mb4',
  });

  try {
    await assertPreconditions(connection, database);
    const writeMode = Boolean(cli.apply || cli.restore);
    await connection.query(
      writeMode ? 'START TRANSACTION' : 'START TRANSACTION READ ONLY',
    );

    const [[serverRow]] = await connection.query<
      (RowDataPacket & { serverId: string })[]
    >('SELECT @@server_uuid AS serverId');
    const serverId = serverRow?.serverId ?? 'unknown';

    if (cli.restore) {
      const backup = JSON.parse(
        readFileSync(cli.restore, 'utf8'),
      ) as BackupDocument;
      const result = await restoreFromBackup({
        connection,
        backup,
        expectedTarget: actualTarget,
        expectedServerId: serverId,
      });
      await connection.commit();
      console.log(
        JSON.stringify(
          {
            mode: 'restore',
            target: actualTarget,
            serverId,
            ...result,
          },
          null,
          2,
        ),
      );
      return;
    }

    const rows = await queryScopedTeacherAccess(
      connection,
      cli.scope,
      writeMode,
    );
    const plan = buildRevokePlan(rows, {
      target: actualTarget,
      serverId,
      scope: cli.scope,
      revokedFeatures: REVOKED_REPORT_FEATURES,
    });

    if (!cli.apply) {
      await connection.commit();
      console.log(
        JSON.stringify(
          {
            mode: 'preview',
            target: actualTarget,
            serverId,
            scope: cli.scope,
            revokedFeatures: REVOKED_REPORT_FEATURES,
            totalTeachers: plan.totalTeachers,
            affectedCount: plan.affectedCount,
            toInsertCount: plan.toInsertCount,
            toUpdateCount: plan.toUpdateCount,
            unchangedCount: plan.unchangedCount,
            fingerprint: plan.fingerprint,
          },
          null,
          2,
        ),
      );
      return;
    }

    const applied = await applyRevokePlan({
      connection,
      plan,
      expectedFingerprint: cli.apply,
      backupPath: cli.backup!,
    });
    await connection.commit();
    console.log(
      JSON.stringify(
        {
          mode: 'apply',
          target: actualTarget,
          serverId,
          scope: cli.scope,
          revokedFeatures: REVOKED_REPORT_FEATURES,
          totalTeachers: plan.totalTeachers,
          affectedCount: plan.affectedCount,
          insertedCount: applied.insertedCount,
          updatedCount: applied.updatedCount,
          unchangedCount: plan.unchangedCount,
          backupPath: plan.affectedCount > 0 ? applied.backupPath : null,
          fingerprint: plan.fingerprint,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(
      `[revoke-report-features] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
