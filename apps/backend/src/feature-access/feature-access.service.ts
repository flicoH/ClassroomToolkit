import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Observable, Subject } from 'rxjs';
import { filter } from 'rxjs/operators';
import {
  FEATURE_ACCESS_CATALOG,
  FEATURE_ACCESS_DENIED_CODE,
  FEATURE_ACCESS_DENIED_MESSAGE,
  LEGACY_DEFAULT_FEATURE_KEYS,
  MAX_FEATURE_KEYS_INPUT_LENGTH,
  TRIAL_EXPIRED_MESSAGE,
  TRIAL_EXPIRED_REASON,
  isValidFeatureKey,
  sortAndDedupeFeatureKeys,
  type FeatureKey,
} from './feature-access.catalog';
import { FeatureAccessDatabase } from './feature-access.database';
import type {
  AdminTeacherFeatureAccessResponse,
  FeatureAccessChangeEvent,
  FeatureTrialSnapshot,
  ReadOnlyFeatureClassroom,
  ResolvedTeacherFeatureAccess,
  TeacherSelfFeatureAccessResponse,
} from './feature-access.types';

const ALLOWED_UPDATE_FIELDS = new Set([
  'allowedFeatureKeys',
  'expectedVersion',
]);

function toUtcIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const str = String(value).trim();
  if (!str) return null;
  const parsed =
    str.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(str)
      ? new Date(str)
      : new Date(`${str.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

@Injectable()
export class FeatureAccessService {
  private readonly logger = new Logger(FeatureAccessService.name);
  private readonly changes$ = new Subject<FeatureAccessChangeEvent>();

  constructor(private readonly database: FeatureAccessDatabase) {}

  /** 订阅指定教师的同进程权限变更事件，辅助长连接及时感知撤权。 */
  onTeacherAccessChanged(
    teacherId: string,
  ): Observable<FeatureAccessChangeEvent> {
    return this.changes$.pipe(filter((event) => event.teacherId === teacherId));
  }

  /**
   * 解析教师当前生效的功能权限；每次从数据库读取，不做跨请求允许缓存。
   * 数据库异常或 JSON 结构损坏时直接抛出 503，严禁降级为兼容集合。
   */
  async getTeacherAccess(
    teacherId: string,
  ): Promise<ResolvedTeacherFeatureAccess> {
    const now = new Date();
    const serverNow = now.toISOString();
    let row;
    try {
      row = await this.database.findByTeacherId(teacherId);
    } catch (error) {
      this.logger.error(
        `读取教师功能权限失败 [teacherId=${teacherId}]`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new ServiceUnavailableException('功能权限服务暂不可用，请稍后重试');
    }

    if (!row) {
      return {
        teacherId,
        allowedFeatureKeys: [...LEGACY_DEFAULT_FEATURE_KEYS],
        source: 'legacy',
        version: 0,
        updatedAt: null,
        serverNow,
        trials: [],
      };
    }

    const parsedKeys = this.parseStoredFeatureKeys(row.featureKeys);
    const parsedExpirations = this.parseStoredFeatureExpirations(
      row.featureExpirations,
    );
    if (
      parsedKeys === null ||
      parsedExpirations === 'corrupted' ||
      typeof row.version !== 'number' ||
      !Number.isInteger(row.version) ||
      row.version < 1
    ) {
      this.logger.error(
        `教师功能权限数据格式异常 [teacherId=${teacherId}, version=${String(row.version)}]`,
      );
      throw new ServiceUnavailableException('功能权限数据异常，请稍后重试');
    }

    const trials: FeatureTrialSnapshot[] = [];
    const nowMs = now.getTime();
    let effectiveKeys = parsedKeys;
    if (parsedExpirations) {
      for (const item of FEATURE_ACCESS_CATALOG) {
        const expiresAt = parsedExpirations[item.key];
        if (!expiresAt) continue;
        const expiresAtMs = new Date(expiresAt).getTime();
        const remainingMs = Math.max(0, expiresAtMs - nowMs);
        trials.push({
          featureKey: item.key,
          expiresAt,
          status: remainingMs > 0 ? 'active' : 'expired',
          remainingMs,
        });
      }
      // 实时剔除已到期的试用功能，无需依赖后台任务即可在到期瞬间自动关闭授权。
      effectiveKeys = parsedKeys.filter((key) => {
        const expiresAt = parsedExpirations[key];
        if (!expiresAt) return true;
        return new Date(expiresAt).getTime() > nowMs;
      });
    }

    return {
      teacherId,
      allowedFeatureKeys: effectiveKeys,
      source: parsedExpirations ? 'trial' : 'explicit',
      version: row.version,
      updatedAt: toUtcIso(row.updatedAt),
      serverNow,
      trials,
    };
  }

  /** 教师读取自身权限快照，不暴露管理员信息和其它教师资料。 */
  async getTeacherSelfAccess(
    teacherId: string,
  ): Promise<TeacherSelfFeatureAccessResponse> {
    const resolved = await this.getTeacherAccess(teacherId);
    return {
      teacherId: resolved.teacherId,
      allowedFeatureKeys: resolved.allowedFeatureKeys,
      version: resolved.version,
      serverNow: resolved.serverNow,
      trials: resolved.trials,
    };
  }

  /** 管理端读取指定教师的完整目录与当前生效配置。 */
  async getAdminTeacherAccess(
    teacherId: string,
  ): Promise<AdminTeacherFeatureAccessResponse> {
    const exists = await this.safeTeacherExists(teacherId);
    if (!exists) throw new NotFoundException('教师不存在');
    const resolved = await this.getTeacherAccess(teacherId);
    return {
      ...resolved,
      features: FEATURE_ACCESS_CATALOG.map((item) => ({ ...item })),
    };
  }

  /** 管理端全量保存指定教师的功能权限，强制校验输入字段与乐观锁版本。 */
  async updateAdminTeacherAccess(
    teacherId: string,
    body: unknown,
    adminId: string | null,
  ): Promise<AdminTeacherFeatureAccessResponse> {
    const { allowedFeatureKeys, expectedVersion } =
      this.validateUpdatePayload(body);

    let result;
    try {
      result = await this.database.saveExplicitAccess(
        teacherId,
        allowedFeatureKeys,
        expectedVersion,
        adminId,
        (raw) => this.parseStoredFeatureKeys(raw),
        (raw) => this.parseStoredFeatureExpirations(raw),
      );
    } catch (error) {
      this.logger.error(
        `保存教师功能权限失败 [teacherId=${teacherId}]`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new ServiceUnavailableException('保存功能权限失败，请稍后重试');
    }

    if (result.status === 'not_found') {
      throw new NotFoundException('教师不存在');
    }
    if (result.status === 'conflict') {
      throw new ConflictException(
        '该教师的功能权限已被其他管理员更新，请重新加载后核对再保存',
      );
    }
    if (result.status === 'corrupted') {
      this.logger.error(
        `保存前检测到功能权限数据损坏 [teacherId=${teacherId}]`,
      );
      throw new ServiceUnavailableException('功能权限数据异常，请稍后重试');
    }

    const finalKeys =
      this.parseStoredFeatureKeys(result.row.featureKeys) ?? allowedFeatureKeys;
    if (result.status === 'saved') {
      this.changes$.next({
        teacherId,
        allowedFeatureKeys: finalKeys,
        version: result.row.version,
      });
    }

    return {
      teacherId,
      features: FEATURE_ACCESS_CATALOG.map((item) => ({ ...item })),
      allowedFeatureKeys: finalKeys,
      source: 'explicit',
      version: result.row.version,
      updatedAt: toUtcIso(result.row.updatedAt),
      serverNow: new Date().toISOString(),
      trials: [],
    };
  }

  /** 校验教师是否满足路由或内部入口所需的功能权限，不满足时抛出结构化 403。 */
  async assertFeatureAccess(
    teacherId: string,
    requiredFeatures: string | readonly string[],
    mode: 'all' | 'any' = 'all',
  ): Promise<void> {
    const features = Array.isArray(requiredFeatures)
      ? requiredFeatures
      : [requiredFeatures];
    if (!features.length) {
      throw this.createDeniedException('unknown');
    }

    // 未知功能标识必须拒绝，不能绕过目录校验。
    const invalidKey = features.find((key) => !isValidFeatureKey(key));
    if (invalidKey !== undefined) {
      throw this.createDeniedException(
        typeof invalidKey === 'string' && invalidKey ? invalidKey : 'unknown',
      );
    }

    const resolved = await this.getTeacherAccess(teacherId);
    const allowed = new Set<string>(resolved.allowedFeatureKeys);

    if (mode === 'any') {
      const ok = features.some((key) => allowed.has(key));
      if (!ok) {
        const expired = resolved.trials.find(
          (trial) =>
            trial.status === 'expired' && features.includes(trial.featureKey),
        );
        throw this.createDeniedException(
          expired?.featureKey ?? features[0]!,
          expired
            ? { reason: TRIAL_EXPIRED_REASON, expiredAt: expired.expiresAt }
            : undefined,
        );
      }
      return;
    }

    const missing = features.find((key) => !allowed.has(key));
    if (missing) {
      const expired = resolved.trials.find(
        (trial) => trial.status === 'expired' && trial.featureKey === missing,
      );
      throw this.createDeniedException(
        missing,
        expired
          ? { reason: TRIAL_EXPIRED_REASON, expiredAt: expired.expiresAt }
          : undefined,
      );
    }
  }

  /** 供后台 worker、定时调度与 SSE 复核权限；数据库或格式异常一律 fail-closed 返回 false。 */
  async hasFeatureAccess(
    teacherId: string,
    featureKey: FeatureKey,
  ): Promise<boolean> {
    if (!teacherId || !isValidFeatureKey(featureKey)) return false;
    try {
      const resolved = await this.getTeacherAccess(teacherId);
      return resolved.allowedFeatureKeys.includes(featureKey);
    } catch {
      return false;
    }
  }

  /** 供任务统计、座位表、宠物积分共享读取的最小只读名册。 */
  async getReadOnlyClassrooms(
    teacherId: string,
  ): Promise<ReadOnlyFeatureClassroom[]> {
    return this.database.findTeacherClassroomsReadOnly(teacherId);
  }

  createDeniedException(
    featureKey: string,
    trialExpired?: { reason: typeof TRIAL_EXPIRED_REASON; expiredAt: string },
  ): ForbiddenException {
    return new ForbiddenException({
      statusCode: 403,
      code: FEATURE_ACCESS_DENIED_CODE,
      message: trialExpired
        ? TRIAL_EXPIRED_MESSAGE
        : FEATURE_ACCESS_DENIED_MESSAGE,
      featureKey,
      ...(trialExpired
        ? {
            reason: trialExpired.reason,
            expiredAt: trialExpired.expiredAt,
          }
        : {}),
    });
  }

  /** 严格校验数据库中的 JSON 功能数组；任何非数组、非字符串或未知标识都视为数据损坏。 */
  parseStoredFeatureKeys(raw: unknown): FeatureKey[] | null {
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
    }
    if (!Array.isArray(parsed)) return null;
    const valid: FeatureKey[] = [];
    for (const item of parsed) {
      if (!isValidFeatureKey(item)) return null;
      valid.push(item);
    }
    return sortAndDedupeFeatureKeys(valid);
  }

  /** 校验数据库中的试用截止时间映射；NULL/空对象视为无试用，任何非法键或时间格式按损坏处理。 */
  parseStoredFeatureExpirations(
    raw: unknown,
  ): Partial<Record<FeatureKey, string>> | null | 'corrupted' {
    if (raw === null || raw === undefined) return null;
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return 'corrupted';
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'corrupted';
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (!entries.length) return null;

    const normalized: Partial<Record<FeatureKey, string>> = {};
    for (const [key, value] of entries) {
      if (!isValidFeatureKey(key) || typeof value !== 'string') {
        return 'corrupted';
      }
      const iso = toUtcIso(value);
      if (!iso) return 'corrupted';
      normalized[key] = iso;
    }
    return normalized;
  }

  private validateUpdatePayload(body: unknown): {
    allowedFeatureKeys: FeatureKey[];
    expectedVersion: number;
  } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('请求参数格式无效');
    }
    const record = body as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_UPDATE_FIELDS.has(key)) {
        throw new BadRequestException(`不支持的参数字段：${key}`);
      }
    }

    const { allowedFeatureKeys, expectedVersion } = record;
    if (
      typeof expectedVersion !== 'number' ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 0
    ) {
      throw new BadRequestException('expectedVersion 必须为非负整数');
    }
    if (!Array.isArray(allowedFeatureKeys)) {
      throw new BadRequestException('allowedFeatureKeys 必须为字符串数组');
    }
    if (allowedFeatureKeys.length > MAX_FEATURE_KEYS_INPUT_LENGTH) {
      throw new BadRequestException('功能列表超出允许长度');
    }

    const validKeys: FeatureKey[] = [];
    for (const item of allowedFeatureKeys) {
      if (!isValidFeatureKey(item)) {
        throw new BadRequestException(
          `包含无效的功能标识：${typeof item === 'string' ? item : String(item)}`,
        );
      }
      validKeys.push(item);
    }

    return {
      allowedFeatureKeys: sortAndDedupeFeatureKeys(validKeys),
      expectedVersion,
    };
  }

  private async safeTeacherExists(teacherId: string): Promise<boolean> {
    try {
      return await this.database.teacherExists(teacherId);
    } catch (error) {
      this.logger.error(
        `查询教师是否存在失败 [teacherId=${teacherId}]`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new ServiceUnavailableException('功能权限服务暂不可用，请稍后重试');
    }
  }
}
