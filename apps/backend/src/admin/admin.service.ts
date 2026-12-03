import { normalizeIp } from '../common/login-ip';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { QueryFailedError } from 'typeorm';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { FeatureAccessService } from '../feature-access/feature-access.service';
import { AdminDatabase } from './admin.database';
import {
  AdminQueryDto,
  ResetTeacherPasswordDto,
  ToggleTeacherAiPermissionDto,
  ToggleTeacherLockDto,
  UpdateReportAiPermissionDto,
} from './admin.dto';
import type { AdminMetadata, AdminDirectory } from './admin.types';
import { dateRange, pageQuery, shanghaiDay } from './analytics/range';
import { FEATURES } from '../analytics/features';
import {
  cleanApiKey,
  decryptReportAiKey,
  encryptReportAiKey,
  envReportAiConfig,
  readReportAiConfig,
  resolveReportAiBalanceUrl,
} from '../semester-reports/report-ai-config';
import {
  otherAiOperations,
  responseUsage,
  trackOtherAiCall,
} from '../semester-reports/other-ai-calls';
/** 管理端跨教师查询与账号管理；不复用绑定 TeacherContext 的教师业务查询层。 */
@Injectable()
export class AdminService {
  /** 注入管理持久层，使业务校验与统计结果组装独立于具体数据库查询。 */
  constructor(
    private readonly database: AdminDatabase,
    @Optional() private readonly featureAccess?: FeatureAccessService,
  ) {}

  /** 读取指定教师的完整功能目录与当前授权快照。 */
  teacherFeatureAccess(id: string) {
    if (!this.featureAccess) {
      throw new ServiceUnavailableException('功能权限服务尚未初始化');
    }
    return this.featureAccess.getAdminTeacherAccess(id);
  }

  /** 全量替换指定教师的功能使用权限，按乐观锁校验并发版本。 */
  updateTeacherFeatureAccess(
    id: string,
    body: unknown,
    adminId: string | null,
  ) {
    if (!this.featureAccess) {
      throw new ServiceUnavailableException('功能权限服务尚未初始化');
    }
    return this.featureAccess.updateAdminTeacherAccess(id, body, adminId);
  }
  blockedIps() {
    return this.database.listBlockedIps();
  }
  updateBlockedIp(body: { ip?: unknown }, remove = false) {
    const ip = normalizeIp(body?.ip);
    if (!ip) throw new BadRequestException('请输入有效的 IPv4 或 IPv6 地址');
    return this.database.updateBlockedIp(ip, remove);
  }
  async reportAiSettings() {
    const repository = this.database.reportAiSettings();
    const stored = await repository.findOne({ where: { id: 'default' } });
    let dbConfig: { baseUrl: string; model: string; apiKey: string } | null =
      null;
    if (stored) {
      try {
        const apiKey = decryptReportAiKey(stored.apiKeyCiphertext).trim();
        const baseUrl = stored.baseUrl.trim().replace(/\/$/, '');
        const model = stored.model.trim();
        if (apiKey && baseUrl && model) {
          dbConfig = { baseUrl, model, apiKey };
        }
      } catch {
        // 优先后端数据库配置；解密失败时安全回退到 .env
      }
    }
    const envConfig = envReportAiConfig();
    const effective = dbConfig
      ? { ...dbConfig, source: 'database' as const }
      : envConfig;
    return {
      baseUrl: effective?.baseUrl ?? '',
      model: effective?.model ?? '',
      apiKeyMasked: effective?.apiKey
        ? `${effective.apiKey.slice(0, 4)}••••${effective.apiKey.slice(-4)}`
        : '',
      configured: Boolean(effective),
      source: effective?.source ?? 'none',
      updatedAt: stored?.updatedAt ?? null,
    };
  }
  async saveReportAiSettings(body: Record<string, unknown>) {
    const repository = this.database.reportAiSettings();
    const baseUrl = String(body.baseUrl ?? '')
      .trim()
      .replace(/\/$/, '');
    const model = String(body.model ?? '').trim();
    let apiKey = cleanApiKey(body.apiKey);
    // A replacement can recover a credential encrypted with an old key.
    if (!apiKey) {
      const existing = await repository.findOne({ where: { id: 'default' } });
      apiKey = existing
        ? cleanApiKey(decryptReportAiKey(existing.apiKeyCiphertext))
        : (envReportAiConfig()?.apiKey ?? '');
    }
    if (!baseUrl || !model || !apiKey)
      throw new BadRequestException('服务地址、API Key 和模型均不能为空');
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new BadRequestException('AI 服务地址格式无效');
    }
    if (
      !['https:', 'http:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    )
      throw new BadRequestException('AI 服务地址必须是无凭据的 HTTP(S) 地址');
    await repository.save(
      repository.create({
        id: 'default',
        baseUrl,
        model: model.slice(0, 100),
        apiKeyCiphertext: encryptReportAiKey(apiKey),
      }),
    );
    return this.reportAiSettings();
  }
  async deleteReportAiSettings() {
    await this.database.reportAiSettings().delete({ id: 'default' });
    return this.reportAiSettings();
  }
  async reportAiBalance() {
    const repository = this.database.reportAiSettings();
    const config = await readReportAiConfig(repository.manager);
    if (!config) throw new BadRequestException('尚未配置 AI 服务');
    const url = resolveReportAiBalanceUrl(config.baseUrl);
    const maskedKey = `${config.apiKey.slice(0, 4)}••••${config.apiKey.slice(-4)}`;
    console.log(
      `[AdminService] 查询 AI Token 余额: URL=${url}, Source=${config.source}, Key=${maskedKey}`,
    );
    return trackOtherAiCall(
      repository.manager,
      { operation: 'balance' },
      async (details) => {
        let response: Response;
        try {
          response = await fetch(url, {
            headers: {
              authorization: `Bearer ${config.apiKey}`,
              accept: 'application/json',
            },
            signal: AbortSignal.timeout(15000),
          });
        } catch {
          throw new ServiceUnavailableException('余额接口连接失败或超时');
        }
        details.httpStatus = response.status;
        const data = (await response.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        details.usage = responseUsage(data);
        if (!response.ok) {
          console.error(
            `[AdminService] 余额接口响应错误: HTTP=${response.status}, URL=${url}, Body=${JSON.stringify(data)}`,
          );
          const upstreamMessage =
            (typeof data?.error === 'object' &&
            data.error &&
            'message' in data.error
              ? String((data.error as { message?: unknown }).message)
              : '') ||
            (typeof data?.message === 'string' ? data.message : '') ||
            '';
          const detail = upstreamMessage ? ` (${upstreamMessage})` : '';
          if (response.status === 401) {
            throw new ServiceUnavailableException(
              `余额接口返回 HTTP 401${detail}：认证失败，请检查 API Key 是否有效、是否含有多余前缀，或在管理后台重新输入保存`,
            );
          }
          if (response.status === 404) {
            throw new ServiceUnavailableException(
              `余额接口返回 HTTP 404${detail}：当前 AI 服务商不支持 /v1/users/me/balance 余额查询端点（该接口为 Moonshot/Kimi 专用）`,
            );
          }
          throw new ServiceUnavailableException(
            `余额接口返回 HTTP ${response.status}${detail}`,
          );
        }
        return {
          data,
          source: config.source,
          queriedAt: new Date().toISOString(),
        };
      },
    );
  }
  /** 查询已授权 AI 报告权限的教师列表与全部教师概览。 */
  async reportAiPermissions() {
    const [authorized, allTeachers] = await Promise.all([
      this.database.listReportAiTeacherPermissions(),
      this.database.listActiveTeachers(),
    ]);
    return {
      authorizedTeachers: authorized.map((row) => ({
        teacherId: String(row.teacherId),
        teacherName: String(row.teacherName),
        teacherUsername: String(row.teacherUsername),
        createdAt: row.createdAt ? String(row.createdAt) : null,
      })),
      allTeachers: allTeachers.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        username: String(row.username),
        status: String(row.status ?? 'active'),
      })),
    };
  }
  /** 管理端快捷配置/切换教师 AI 报告权限。 */
  async updateReportAiPermission(body: UpdateReportAiPermissionDto) {
    if (!body?.teacherId || typeof body?.enabled !== 'boolean') {
      throw new BadRequestException('教师ID或授权状态参数无效');
    }
    const updated = await this.database.setReportAiTeacherPermission(
      body.teacherId,
      body.enabled,
    );
    if (!updated) throw new NotFoundException('教师不存在');
    return {
      teacherId: body.teacherId,
      hasAiReportPermission: body.enabled,
    };
  }
  /** 管理员针对指定教师切换 AI 报告授权。 */
  async toggleTeacherAiPermission(
    id: string,
    body: ToggleTeacherAiPermissionDto,
  ) {
    if (typeof body?.enabled !== 'boolean') {
      throw new BadRequestException('授权状态参数无效');
    }
    const updated = await this.database.setReportAiTeacherPermission(
      id,
      body.enabled,
    );
    if (!updated) throw new NotFoundException('教师不存在');
    return {
      id,
      teacherId: id,
      hasAiReportPermission: body.enabled,
    };
  }
  /** 按时间范围、学生及模型状态筛选学期报告大模型调用 Token 消耗。 */
  async reportTokenUsage(q: AdminQueryDto) {
    const range = dateRange(q);
    const page = pageQuery(q);
    return this.database.findReportTokenUsage(q, range, page);
  }
  async otherAiUsage(q: AdminQueryDto) {
    if (
      q.kind &&
      !otherAiOperations.some((operation) => operation === q.kind)
    ) {
      throw new BadRequestException('无效的调用类型');
    }
    if (q.status && !['responded', 'failed'].includes(q.status)) {
      throw new BadRequestException('无效的调用状态');
    }
    const range = dateRange(q);
    const page = pageQuery(q);
    try {
      return await this.database.findOtherAiUsage(q, range, page);
    } catch (error) {
      // Missing storage is distinguishable from a valid range with no calls.
      if (
        error instanceof QueryFailedError &&
        (error.driverError as { code?: string }).code === 'ER_NO_SUCH_TABLE'
      ) {
        throw new ServiceUnavailableException(
          '其他 AI 调用流水表尚未就绪，请执行后端迁移 AddOtherAiCalls20261117000000 后重试。',
        );
      }
      throw error;
    }
  }
  /** 获取指定报告在筛选时间范围内的逐次模型调用明细。 */
  async reportTokenCalls(reportId: string, q: AdminQueryDto) {
    if (!reportId || typeof reportId !== 'string') {
      throw new BadRequestException('无效的报告 ID');
    }
    const range = dateRange(q);
    const page = pageQuery(q);
    const result = await this.database.findReportTokenCalls(
      reportId,
      q,
      range,
      page,
    );
    if (!result) {
      throw new NotFoundException('报告不存在');
    }
    return result;
  }
  /** 沿用教师登录的 PBKDF2 参数，每次重置生成新盐，不返回或记录密码。 */
  async resetTeacherPassword(id: string, body: ResetTeacherPasswordDto) {
    const password = body?.password;
    if (
      typeof password !== 'string' ||
      password.length < 6 ||
      password.length > 256
    ) {
      throw new BadRequestException('密码长度须为 6–256 位');
    }
    const salt = randomBytes(16).toString('hex');
    const hash = pbkdf2Sync(password, salt, 120_000, 64, 'sha512').toString(
      'hex',
    );
    const updated = await this.database.resetTeacherPassword(id, hash, salt);
    if (!updated) throw new NotFoundException('教师不存在');
    return { reset: true };
  }
  /** 管理员锁定或解锁教师账号，锁定后注销该教师所有在线会话。 */
  async toggleTeacherLock(id: string, body: ToggleTeacherLockDto) {
    if (typeof body?.locked !== 'boolean') {
      throw new BadRequestException('锁定状态参数无效');
    }
    const updated = await this.database.updateTeacherLock(id, body.locked);
    if (!updated) throw new NotFoundException('教师不存在');
    return {
      id,
      locked: body.locked,
      status: body.locked ? 'locked' : 'active',
    };
  }
  /** 管理员永久删除教师账号及名下全部关联业务数据。 */
  async deleteTeacher(id: string) {
    const deleted = await this.database.deleteTeacher(id);
    if (!deleted) throw new NotFoundException('教师不存在');
    return { deleted: true };
  }
  /** 采集起点由迁移保存，不能用第一条事件时间替代，以免将尚无使用误判为未采集。 */
  async metadata(): Promise<AdminMetadata> {
    const [row] = await this.database.findMetadata();
    return {
      startedAt: row?.startedAt ? String(row.startedAt) : null,
      timezone: 'Asia/Shanghai',
      updatedAt: new Date().toISOString(),
    };
  }
  /** 学生数只统计学生主表档案；其他课堂工具的学生副本及管理员账号不计入。 */
  async overview() {
    const today = dateRange({ start: shanghaiDay(), end: shanghaiDay() });
    const [row] = await this.database.findOverview(today);
    return {
      ...Object.fromEntries(
        Object.entries(row ?? {}).map(([k, v]) => [k, Number(v)]),
      ),
      ...(await this.metadata()),
    };
  }
  /** 注册趋势基于现存教师账号；先转换历史存储时区，再按北京时间分日。 */
  async registrations(q: AdminQueryDto) {
    const range = dateRange(q);
    const rows = await this.database.findRegistrationDays(range);
    const [baseline] = await this.database.countRegistrationsBefore(range.from);
    // 加上所选范围之前的账号数，累计曲线才不会在每次切换日期后重新从零开始。
    let cumulative = Number(baseline!.count);
    const series = range.days.map((date) => {
      const count = Number(rows.find((r) => r.date === date)?.count || 0);
      cumulative += count;
      return { date, count, cumulative };
    });
    return {
      series,
      total: series.reduce((sum, r) => sum + r.count, 0),
      ...(await this.metadata()),
    };
  }
  /** 主动登录、自动登录、失败与有效使用分别聚合；整个周期独立去重，不能累加每日人数。 */
  async logins(q: AdminQueryDto) {
    const r = dateRange(q);
    const rows = await this.database.findLoginDays(r, q.teacherId);
    const [total] = await this.database.findLoginTotals(r, q.teacherId);
    const meta = await this.metadata();
    const firstDay = meta.startedAt
      ? shanghaiDay(new Date(meta.startedAt))
      : null;
    const series = r.days.map((date) => {
      const row = rows.find((x) => x.date === date);
      return {
        date,
        ...Object.fromEntries(
          [
            'logins',
            'teachers',
            'failures',
            'autoLogins',
            'activeTeachers',
          ].map((key) => [
            key,
            !firstDay || date < firstDay ? null : Number(row?.[key] || 0),
          ]),
        ),
      };
    });
    return {
      hasCoverage: Boolean(
        meta.startedAt &&
        new Date(meta.startedAt).getTime() <
          new Date(r.to.replace(' ', 'T') + 'Z').getTime(),
      ),
      series,
      totals: Object.fromEntries(
        Object.entries(total ?? {}).map(([k, v]) => [k, Number(v || 0)]),
      ),
      ...meta,
    };
  }
  /** 分页返回持久化登录事件，退出或会话过期不会删除这些历史记录。 */
  async loginRecords(q: AdminQueryDto) {
    const r = dateRange(q),
      p = pageQuery(q);
    if (q.kind && !['login', 'login_failed', 'auto_login'].includes(q.kind))
      throw new BadRequestException('无效的登录类型');
    return this.database.findLoginRecords(q, r, p);
  }
  /** 默认按使用教师数识别热门功能；使用率分母为同一周期有效使用的去重教师数。 */
  async features(q: AdminQueryDto) {
    const r = dateRange(q);
    const current = await this.database.findFeatureUsage(
      r.from,
      r.to,
      q.teacherId,
    );
    const previous = await this.database.findFeatureUsage(
      r.previousFrom,
      r.previousTo,
      q.teacherId,
    );
    const [active] = await this.database.countActiveTeachers(r, q.teacherId);
    const meta = await this.metadata();
    // 只有上一等长周期完全落在采集开始之后，才展示环比，避免缺失历史造成虚假增长。
    const comparable = Boolean(
      meta.startedAt &&
      new Date(meta.startedAt).getTime() <=
        new Date(r.previousFrom.replace(' ', 'T') + 'Z').getTime(),
    );
    const items = Object.entries(FEATURES).map(([key, name]) => {
      const row = current.find((x) => x.feature === key),
        prev = previous.find((x) => x.feature === key);
      const teachers = Number(row?.teachers || 0),
        previousTeachers = Number(prev?.teachers || 0);
      return {
        key,
        name,
        teachers,
        uses: Number(row?.uses || 0),
        openTeachers: Number(row?.openTeachers || 0),
        usageRate: Number(active!.count) ? teachers / Number(active!.count) : 0,
        previousTeachers,
        change: !comparable
          ? '无完整对比数据'
          : previousTeachers
            ? `${(((teachers - previousTeachers) / previousTeachers) * 100).toFixed(1)}%`
            : teachers
              ? '新增使用'
              : '—',
      };
    });
    items.sort((a, b) =>
      q.sort === 'uses' ? b.uses - a.uses : b.teachers - a.teachers,
    );
    return {
      hasCoverage: Boolean(
        meta.startedAt &&
        new Date(meta.startedAt).getTime() <
          new Date(r.to.replace(' ', 'T') + 'Z').getTime(),
      ),
      items,
      activeTeachers: Number(active!.count),
      ...meta,
    };
  }
  /** 补齐范围内的每一天；未开始采集的日期返回 null，已采集但无使用的日期返回 0。 */
  async featureTrend(key: string, q: AdminQueryDto) {
    if (!Object.hasOwn(FEATURES, key))
      throw new BadRequestException('未知功能');
    const r = dateRange(q);
    const rows = await this.database.findFeatureDays(key, r, q.teacherId);
    const meta = await this.metadata(),
      firstDay = meta.startedAt ? shanghaiDay(new Date(meta.startedAt)) : null;
    return {
      name: FEATURES[key],
      series: r.days.map((date) => {
        const row = rows.find((x) => x.date === date);
        return {
          date,
          uses: !firstDay || date < firstDay ? null : Number(row?.uses || 0),
          teachers:
            !firstDay || date < firstDay ? null : Number(row?.teachers || 0),
        };
      }),
      ...meta,
    };
  }
  /** 校验分页和日期范围，再委托持久层读取只读目录。 */
  async list(kind: AdminDirectory, q: AdminQueryDto) {
    const pagination = pageQuery(q);
    const range =
      kind === 'teachers' && (q.start || q.end) ? dateRange(q) : undefined;
    return this.database.findDirectory(kind, q, pagination, range);
  }
  /** 校验分页后读取教师意见列表。 */
  feedback(q: AdminQueryDto) {
    return this.database.findFeedback(q, pageQuery(q));
  }
  /** 详情只暴露展示字段，并将登录与功能查询限定到指定教师。 */
  async teacher(id: string, q: AdminQueryDto) {
    const [profile] = await this.database.findTeacherById(id);
    if (!profile) throw new NotFoundException('教师不存在');
    const [stats] = await this.database.findTeacherStats(id);
    const hasAiReportPermission =
      await this.database.hasReportAiTeacherPermission(id);
    return {
      ...profile,
      ...stats,
      hasAiReportPermission,
      logins: await this.logins({ ...q, teacherId: id }),
      features: await this.features({ ...q, teacherId: id, sort: 'uses' }),
    };
  }
}
