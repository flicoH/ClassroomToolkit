import { ipLocation } from '../common/ip-location';
import { Optional } from '@nestjs/common';
import { AnalyticsService } from '../analytics/analytics.service';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  createHash,
  pbkdf2,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { createEntityId } from '../common/id';
import {
  ChangePasswordDto,
  ConfirmBindEmailDto,
  LoginTeacherDto,
  LogoutTeacherDto,
  RegisterTeacherDto,
  ResetPasswordWithCodeDto,
  SendBindEmailCodeDto,
  SendPasswordResetCodeDto,
} from './teacher-auth.dto';
import { SmtpMailerService } from './smtp-mailer';
import { TeacherAuthDatabase } from './teacher-auth.database';
import { Teacher, TeacherProfile } from './teacher-auth.types';

export const RESET_DEFAULT_PASSWORD = '123456';
export const RESET_CODE_TTL_MINUTES = 10;
export const RESET_CODE_COOLDOWN_MS = 60_000;
export const RESET_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_BINDING_REQUIRED_CODE = 'EMAIL_BINDING_REQUIRED';
export const EMAIL_BINDING_REQUIRED_MESSAGE =
  '请先绑定真实邮箱后再使用系统功能';

const sessionDays = 7;
const loginWindowMs = 15 * 60_000;
const registerWindowMs = 60 * 60_000;
const resetSendWindowMs = 60 * 60_000;
const resetVerifyWindowMs = 15 * 60_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'invalid',
  'localhost',
  'local',
]);

/** 判断邮箱域名是否为 RFC 2606 等占位域（含历史未填邮箱默认生成的 @example.com）。 */
export function isPlaceholderEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0) return true;
  const domain = normalized.slice(atIndex + 1);
  return (
    PLACEHOLDER_EMAIL_DOMAINS.has(domain) ||
    domain.endsWith('.example') ||
    domain.endsWith('.invalid') ||
    domain.endsWith('.localhost') ||
    domain.endsWith('.local')
  );
}

/** 判断教师当前邮箱是否属于“未绑定真实邮箱”状态（空值、非法格式或历史占位邮箱）。 */
export function isTeacherEmailUnbound(email?: string | null): boolean {
  if (!email) return true;
  const normalized = email.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(normalized)) return true;
  return isPlaceholderEmail(normalized);
}

@Injectable()
export class TeacherAuthService {
  private readonly logger = new Logger(TeacherAuthService.name);
  /** 单进程按来源限流；多副本部署时应迁移到共享存储。 */
  private readonly attempts = new Map<
    string,
    { count: number; expiresAt: number }
  >();
  constructor(
    private readonly database: TeacherAuthDatabase,
    @Optional() private readonly analytics?: AnalyticsService,
    @Optional() private readonly mailer?: SmtpMailerService,
  ) {}

  /** 注册教师账号，创建会话并记录注册与自动登录事件。 */
  async register(dto: RegisterTeacherDto, clientKey = 'unknown') {
    await this.checkIp(clientKey);
    const { username, password, name, email, avatar } =
      this.validateRegisterInput(dto);
    this.consumeAttempt(
      `register:${clientKey}:${username}`,
      5,
      registerWindowMs,
    );
    if (await this.database.findTeacherByUsername(username))
      throw new BadRequestException('用户名已存在');
    if (
      typeof this.database.findTeachersByEmail === 'function' &&
      (await this.database.findTeachersByEmail(email)).length > 0
    ) {
      throw new BadRequestException('该邮箱已被注册');
    }

    const salt = randomBytes(16).toString('hex');
    const teacher: Teacher = {
      id: createEntityId('teacher'),
      username,
      name: name || username,
      email,
      avatar,
      passwordHash: await this.hashPassword(password, salt),
      passwordSalt: salt,
      status: 'active',
      lockedAt: null,
      createdAt: new Date().toISOString(),
    };

    await this.database.saveTeacher(teacher);
    const result = await this.createAuthResult(teacher);
    await this.analytics?.record(teacher.id, 'register');
    await this.analytics?.record(
      teacher.id,
      'auto_login',
      undefined,
      undefined,
      undefined,
      clientKey,
      await ipLocation(clientKey),
    );
    return result;
  }

  /** 校验教师账号密码，登录成功后创建会话。 */
  async login(dto: LoginTeacherDto, clientKey = 'unknown') {
    await this.checkIp(clientKey);
    const { username, password } = this.validateLoginInput(dto);
    // BFF 部署下多个教师可能共享代理地址，账号维度避免一人失败锁住全部用户。
    const attemptKey = `login:${clientKey}:${username}`;
    this.consumeAttempt(attemptKey, 10, loginWindowMs);
    const teacher = await this.database.findTeacherByUsername(username);
    // 不存在的账号也执行同成本派生，避免用户名枚举并保持限流成本一致。
    const valid = teacher
      ? await this.verifyPassword(password, teacher)
      : await this.verifyUnknownPassword(password);
    if (!teacher || !valid) {
      await this.analytics?.record(
        teacher?.id ?? null,
        'login_failed',
        undefined,
        undefined,
        undefined,
        clientKey,
        await ipLocation(clientKey),
      );
      throw new UnauthorizedException('用户名或密码错误');
    }
    if (teacher.status === 'locked') {
      throw new ForbiddenException({
        code: 'TEACHER_ACCOUNT_LOCKED',
        message: '该教师账号已被锁定，无法登录，请联系管理员处理',
      });
    }
    this.attempts.delete(attemptKey);
    const result = await this.createAuthResult(teacher);
    await this.analytics?.record(
      teacher.id,
      'login',
      undefined,
      undefined,
      undefined,
      clientKey,
      await ipLocation(clientKey),
    );
    return result;
  }

  /** 仅教师登录和注册自动登录受限；管理员使用独立认证服务。 */
  private async checkIp(ip: string, token?: string) {
    if (await this.database.isIpBlocked(ip)) {
      // 撤销当前令牌，防止切换网络或解封后复用已强制退出的会话。
      if (token) await this.logout({ token });
      throw new ForbiddenException({
        code: 'IP_LOGIN_BLOCKED',
        message: '禁止账号登录，请联系管理员解封',
      });
    }
  }

  /** 复用认证逻辑返回当前教师资料。 */
  async me(token: string) {
    return this.authenticate(token);
  }

  /** 通过会话令牌认证教师身份。 */
  async authenticate(token: string, ip?: string) {
    if (ip) await this.checkIp(ip, token);
    const teacher = await this.getTeacherByToken(token);
    return this.toProfile(teacher);
  }

  /** 删除指定教师会话，允许重复调用保持幂等。 */
  async logout(dto: LogoutTeacherDto) {
    const session = await this.database.findSessionByToken(
      this.hashToken(dto.token),
    );
    if (session) await this.database.deleteSession(session.id);
    return { loggedOut: true };
  }

  /** 发送忘记密码 6 位数字验证码至教师注册邮箱（有效期 10 分钟，60 秒冷却）。 */
  async sendPasswordResetCode(
    dto: SendPasswordResetCodeDto,
    clientKey = 'unknown',
  ) {
    await this.checkIp(clientKey);
    const input = (dto ?? {}) as unknown as Record<string, unknown>;
    const email = this.validateEmail(input.email);
    const username = this.optionalString(input.username, '用户名', 64);

    this.consumeAttempt(`reset-send-ip:${clientKey}`, 10, resetSendWindowMs);

    const teacher = await this.resolveResetTeacher(email, username);
    if (!this.mailer) {
      throw new ServiceUnavailableException(
        '邮件服务暂不可用，请联系系统管理员',
      );
    }

    const now = Date.now();
    const latest = await this.runResetCodeStorage(() =>
      this.database.findLatestResetCodeByTeacher(teacher.id),
    );
    if (latest) {
      const elapsedMs = now - new Date(latest.createdAt).getTime();
      if (elapsedMs < RESET_CODE_COOLDOWN_MS) {
        const waitSeconds = Math.max(
          1,
          Math.ceil((RESET_CODE_COOLDOWN_MS - elapsedMs) / 1000),
        );
        throw new HttpException(
          `验证码发送过于频繁，请 ${waitSeconds} 秒后再试`,
          429,
        );
      }
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeRecord = {
      id: createEntityId('reset'),
      teacherId: teacher.id,
      email,
      codeHash: this.hashToken(code),
      attempts: 0,
      expiresAt: new Date(now + RESET_CODE_TTL_MINUTES * 60_000).toISOString(),
      usedAt: null,
      createdAt: new Date(now).toISOString(),
    };

    await this.runResetCodeStorage(() =>
      this.database.savePasswordResetCode(codeRecord),
    );
    try {
      await this.mailer.sendPasswordResetCode(
        email,
        code,
        teacher.username,
        RESET_CODE_TTL_MINUTES,
      );
    } catch (error) {
      // 发信失败时清理刚写入的记录，不阻塞用户排查配置后重试。
      await this.database
        .deletePasswordResetCode(codeRecord.id)
        .catch(() => undefined);
      throw error;
    }

    return {
      sent: true,
      cooldownSeconds: Math.floor(RESET_CODE_COOLDOWN_MS / 1000),
      expiresInMinutes: RESET_CODE_TTL_MINUTES,
      message: `验证码已发送至 ${email}，请在 ${RESET_CODE_TTL_MINUTES} 分钟内完成验证`,
    };
  }

  /** 校验 6 位邮箱验证码，通过后将密码重置为 123456 并强制注销所有既有会话。 */
  async resetPasswordWithCode(
    dto: ResetPasswordWithCodeDto,
    clientKey = 'unknown',
  ) {
    await this.checkIp(clientKey);
    const input = (dto ?? {}) as unknown as Record<string, unknown>;
    const email = this.validateEmail(input.email);
    const code = this.requiredString(input.code, '验证码', 6);
    if (!/^\d{6}$/.test(code)) {
      throw new BadRequestException('请输入 6 位数字验证码');
    }
    const username = this.optionalString(input.username, '用户名', 64);

    this.consumeAttempt(
      `reset-verify:${clientKey}:${email}`,
      15,
      resetVerifyWindowMs,
    );

    const teacher = await this.resolveResetTeacher(email, username);
    const latest = await this.runResetCodeStorage(() =>
      this.database.findLatestResetCodeByTeacher(teacher.id),
    );
    if (
      !latest ||
      latest.usedAt !== null ||
      new Date(latest.expiresAt).getTime() <= Date.now() ||
      latest.attempts >= RESET_CODE_MAX_ATTEMPTS
    ) {
      throw new BadRequestException('验证码无效或已过期，请重新获取');
    }

    const actualHash = Buffer.from(this.hashToken(code), 'hex');
    const expectedHash = Buffer.from(latest.codeHash, 'hex');
    const matched =
      actualHash.length === expectedHash.length &&
      timingSafeEqual(actualHash, expectedHash);
    if (!matched) {
      const nextAttempts = await this.database.incrementResetCodeAttempts(
        latest.id,
      );
      if (nextAttempts >= RESET_CODE_MAX_ATTEMPTS) {
        throw new BadRequestException('验证码错误次数过多，请重新获取');
      }
      throw new BadRequestException('验证码错误，请核对后重试');
    }

    const salt = randomBytes(16).toString('hex');
    const passwordHash = await this.hashPassword(RESET_DEFAULT_PASSWORD, salt);
    const completed = await this.database.completePasswordReset(
      teacher.id,
      latest.id,
      passwordHash,
      salt,
    );
    if (!completed) {
      throw new BadRequestException('验证码已使用，请重新获取');
    }

    return {
      reset: true,
      username: teacher.username,
      message: `密码已重置为 ${RESET_DEFAULT_PASSWORD}，请立即登录并自行修改密码`,
    };
  }

  /** 已登录教师自助修改密码，同步撤销其他设备会话。 */
  async changePassword(
    teacherId: string,
    dto: ChangePasswordDto,
    currentToken?: string,
  ) {
    const input = (dto ?? {}) as unknown as Record<string, unknown>;
    const currentPassword = this.requiredString(
      input.currentPassword,
      '当前密码',
      256,
      false,
    );
    const newPassword = this.requiredString(
      input.newPassword,
      '新密码',
      256,
      false,
    );
    if (newPassword.length < 6) {
      throw new BadRequestException('新密码至少需要 6 位');
    }
    if (newPassword === currentPassword) {
      throw new BadRequestException('新密码不能与当前密码相同');
    }

    const teacher = await this.database.findTeacherById(teacherId);
    if (!teacher) throw new UnauthorizedException('教师账号不存在');
    if (teacher.status === 'locked') {
      throw new ForbiddenException({
        code: 'TEACHER_ACCOUNT_LOCKED',
        message: '该教师账号已被锁定，请联系管理员处理',
      });
    }

    const valid = await this.verifyPassword(currentPassword, teacher);
    if (!valid) {
      throw new BadRequestException('当前密码不正确');
    }

    const salt = randomBytes(16).toString('hex');
    const passwordHash = await this.hashPassword(newPassword, salt);
    await this.database.updateTeacherPassword(
      teacher.id,
      passwordHash,
      salt,
      currentToken ? this.hashToken(currentToken) : undefined,
    );

    return {
      changed: true,
      message: '密码修改成功',
    };
  }

  /** 旧账号登录后尚未绑定真实邮箱时，发送 6 位邮箱绑定验证码（有效期 10 分钟，60 秒冷却）。 */
  async sendBindEmailCode(
    teacherId: string,
    dto: SendBindEmailCodeDto,
    clientKey = 'unknown',
  ) {
    const teacher = await this.database.findTeacherById(teacherId);
    if (!teacher) throw new UnauthorizedException('教师账号不存在');
    if (teacher.status === 'locked') {
      throw new ForbiddenException({
        code: 'TEACHER_ACCOUNT_LOCKED',
        message: '该教师账号已被锁定，请联系管理员处理',
      });
    }
    if (!isTeacherEmailUnbound(teacher.email)) {
      throw new BadRequestException('当前账号已绑定邮箱，无需重复绑定');
    }

    const input = (dto ?? {}) as unknown as Record<string, unknown>;
    const email = this.validateEmail(input.email);

    this.consumeAttempt(
      `bind-email-send:${teacher.id}:${clientKey}`,
      10,
      resetSendWindowMs,
    );

    const existing = await this.database.findTeachersByEmail(email);
    if (existing.some((other) => other.id !== teacher.id)) {
      throw new BadRequestException('该邮箱已被其他账号绑定，请更换邮箱');
    }

    if (!this.mailer) {
      throw new ServiceUnavailableException(
        '邮件服务暂不可用，请联系系统管理员',
      );
    }

    const now = Date.now();
    const latest = await this.runEmailBindStorage(() =>
      this.database.findLatestEmailBindCodeByTeacher(teacher.id),
    );
    if (latest) {
      const elapsedMs = now - new Date(latest.createdAt).getTime();
      if (elapsedMs < RESET_CODE_COOLDOWN_MS) {
        const waitSeconds = Math.max(
          1,
          Math.ceil((RESET_CODE_COOLDOWN_MS - elapsedMs) / 1000),
        );
        throw new HttpException(
          `验证码发送过于频繁，请 ${waitSeconds} 秒后再试`,
          429,
        );
      }
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeRecord = {
      id: createEntityId('bindmail'),
      teacherId: teacher.id,
      email,
      codeHash: this.hashToken(code),
      attempts: 0,
      expiresAt: new Date(now + RESET_CODE_TTL_MINUTES * 60_000).toISOString(),
      usedAt: null,
      createdAt: new Date(now).toISOString(),
    };

    await this.runEmailBindStorage(() =>
      this.database.saveEmailBindCode(codeRecord),
    );
    try {
      await this.mailer.sendEmailBindCode(
        email,
        code,
        teacher.username,
        RESET_CODE_TTL_MINUTES,
      );
    } catch (error) {
      await this.database
        .deleteEmailBindCode(codeRecord.id)
        .catch(() => undefined);
      throw error;
    }

    return {
      sent: true,
      email,
      cooldownSeconds: Math.floor(RESET_CODE_COOLDOWN_MS / 1000),
      expiresInMinutes: RESET_CODE_TTL_MINUTES,
      message: `验证码已发送至 ${email}，请在 ${RESET_CODE_TTL_MINUTES} 分钟内完成绑定`,
    };
  }

  /** 校验 6 位邮箱验证码并完成旧账号邮箱绑定，返回最新教师资料。 */
  async confirmBindEmail(
    teacherId: string,
    dto: ConfirmBindEmailDto,
    clientKey = 'unknown',
  ) {
    const teacher = await this.database.findTeacherById(teacherId);
    if (!teacher) throw new UnauthorizedException('教师账号不存在');
    if (teacher.status === 'locked') {
      throw new ForbiddenException({
        code: 'TEACHER_ACCOUNT_LOCKED',
        message: '该教师账号已被锁定，请联系管理员处理',
      });
    }
    if (!isTeacherEmailUnbound(teacher.email)) {
      throw new BadRequestException('当前账号已绑定邮箱，无需重复绑定');
    }

    const input = (dto ?? {}) as unknown as Record<string, unknown>;
    const email = this.validateEmail(input.email);
    const code = this.requiredString(input.code, '验证码', 6);
    if (!/^\d{6}$/.test(code)) {
      throw new BadRequestException('请输入 6 位数字验证码');
    }

    this.consumeAttempt(
      `bind-email-verify:${teacher.id}:${clientKey}`,
      15,
      resetVerifyWindowMs,
    );

    const latest = await this.runEmailBindStorage(() =>
      this.database.findLatestEmailBindCodeByTeacher(teacher.id),
    );
    if (
      !latest ||
      latest.usedAt !== null ||
      latest.email !== email ||
      new Date(latest.expiresAt).getTime() <= Date.now() ||
      latest.attempts >= RESET_CODE_MAX_ATTEMPTS
    ) {
      throw new BadRequestException('验证码无效或已过期，请重新获取');
    }

    const actualHash = Buffer.from(this.hashToken(code), 'hex');
    const expectedHash = Buffer.from(latest.codeHash, 'hex');
    const matched =
      actualHash.length === expectedHash.length &&
      timingSafeEqual(actualHash, expectedHash);
    if (!matched) {
      const nextAttempts = await this.runEmailBindStorage(() =>
        this.database.incrementEmailBindCodeAttempts(latest.id),
      );
      if (nextAttempts >= RESET_CODE_MAX_ATTEMPTS) {
        throw new BadRequestException('验证码错误次数过多，请重新获取');
      }
      throw new BadRequestException('验证码错误，请核对后重试');
    }

    const result = await this.runEmailBindStorage(() =>
      this.database.completeEmailBinding(teacher.id, latest.id, email),
    );
    if (result === 'email_taken') {
      throw new BadRequestException('该邮箱已被其他账号绑定，请更换邮箱');
    }
    if (result === 'already_used') {
      throw new BadRequestException('验证码已使用，请重新获取');
    }

    return {
      ...this.toProfile({ ...teacher, email }),
      message: '邮箱绑定成功',
    };
  }

  private async resolveResetTeacher(
    email: string,
    username?: string,
  ): Promise<Teacher> {
    const matched = await this.database.findTeachersByEmail(email);
    if (!matched.length) {
      throw new BadRequestException('该邮箱未绑定教师账号，请核对后重试');
    }
    let teacher: Teacher | undefined;
    if (username) {
      teacher = matched.find((item) => item.username === username);
      if (!teacher) {
        throw new BadRequestException('邮箱与用户名不匹配，请核对后重试');
      }
    } else if (matched.length > 1) {
      throw new BadRequestException(
        '该邮箱关联了多个历史账号，请填写用户名后再试或联系系统管理员',
      );
    } else {
      teacher = matched[0];
    }

    if (teacher!.status === 'locked') {
      throw new ForbiddenException({
        code: 'TEACHER_ACCOUNT_LOCKED',
        message: '该教师账号已被锁定，无法重置密码，请联系管理员处理',
      });
    }
    return teacher!;
  }

  /**
   * 拦截验证码表尚未迁移（ER_NO_SUCH_TABLE / 1146）时的底层 SQL 异常，返回明确的 503 运维提示而非未捕获 500。
   */
  private async runResetCodeStorage<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (this.isMissingTableError(error)) {
        this.logger.error(
          'teacher_password_reset_codes 表不存在，请执行 pnpm --filter ClassRoomToolkitBackend migration:run',
        );
        throw new ServiceUnavailableException(
          '找回密码服务尚未完成初始化（请联系管理员执行数据库迁移）',
        );
      }
      throw error;
    }
  }

  private async runEmailBindStorage<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (this.isMissingTableError(error)) {
        this.logger.error(
          'teacher_email_bind_codes 表不存在，请执行 pnpm --filter ClassRoomToolkitBackend migration:run',
        );
        throw new ServiceUnavailableException(
          '邮箱绑定服务尚未完成初始化（请联系管理员执行数据库迁移）',
        );
      }
      throw error;
    }
  }

  private isMissingTableError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as {
      code?: unknown;
      errno?: unknown;
      driverError?: { code?: unknown; errno?: unknown };
    };
    const code = candidate.driverError?.code ?? candidate.code;
    const errno = candidate.driverError?.errno ?? candidate.errno;
    return code === 'ER_NO_SUCH_TABLE' || errno === 1146;
  }

  /**
   * 登录成功后返回前端可直接使用的用户信息，并额外带 token。
   * token 明文只在响应中出现一次，数据库中保存的是摘要。
   */
  private async createAuthResult(teacher: Teacher) {
    const token = randomBytes(32).toString('hex');
    const session = {
      id: createEntityId('session'),
      teacherId: teacher.id,
      token: this.hashToken(token),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(
        Date.now() + sessionDays * 24 * 60 * 60 * 1000,
      ).toISOString(),
    };
    await this.database.saveSession(session);
    return { ...this.toProfile(teacher), token };
  }

  /** 通过令牌摘要查找有效会话和教师账号。 */
  private async getTeacherByToken(token: string) {
    if (!token) throw new UnauthorizedException('未登录');
    const session = await this.database.findSessionByToken(
      this.hashToken(token),
    );
    if (!session || new Date(session.expiresAt).getTime() < Date.now()) {
      throw new UnauthorizedException('登录已过期');
    }
    const teacher = await this.database.findTeacherById(session.teacherId);
    if (!teacher) throw new UnauthorizedException('教师账号不存在');
    if (teacher.status === 'locked') {
      await this.database.deleteSession(session.id);
      throw new UnauthorizedException('该教师账号已被锁定，登录已失效');
    }
    return teacher;
  }

  /** 使用 PBKDF2 对密码加盐哈希，避免以明文保存教师密码。 */
  private hashPassword(password: string, salt: string): Promise<string> {
    return new Promise((resolve, reject) => {
      pbkdf2(password, salt, 120_000, 64, 'sha512', (error, result) => {
        if (error) reject(error);
        else resolve(result.toString('hex'));
      });
    });
  }

  /** 使用恒定时间比较校验教师密码。 */
  private async verifyPassword(password: string, teacher: Teacher) {
    const actual = Buffer.from(
      await this.hashPassword(password, teacher.passwordSalt),
      'hex',
    );
    const expected = Buffer.from(teacher.passwordHash, 'hex');
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  }

  /** 对未知账号执行固定成本校验，返回值始终为 false。 */
  private async verifyUnknownPassword(password: string) {
    const actual = Buffer.from(
      await this.hashPassword(password, 'invalid-account-salt'),
      'hex',
    );
    const expected = Buffer.alloc(64);
    return timingSafeEqual(actual, expected) && false;
  }

  private validateRegisterInput(dto: RegisterTeacherDto) {
    const input = (dto ?? {}) as unknown as Record<string, unknown>;
    const username = this.requiredString(input.username, '用户名', 64);
    const password = this.requiredString(input.password, '密码', 256, false);
    if (password.length < 6) throw new BadRequestException('密码至少需要 6 位');
    const email = this.validateEmail(input.email);
    return {
      username,
      password,
      name: this.optionalString(input.name, '姓名', 64),
      email,
      avatar: this.optionalString(input.avatar, '头像', 512),
    };
  }

  private validateEmail(value: unknown): string {
    const normalized = this.requiredString(value, '邮箱', 128).toLowerCase();
    if (!EMAIL_PATTERN.test(normalized)) {
      throw new BadRequestException('请输入有效的邮箱地址');
    }
    if (isPlaceholderEmail(normalized)) {
      throw new BadRequestException(
        '请输入真实有效的邮箱地址，不能使用示例占位邮箱',
      );
    }
    return normalized;
  }

  private validateLoginInput(dto: LoginTeacherDto) {
    const input = dto as unknown as Record<string, unknown>;
    return {
      username: this.requiredString(input.username, '用户名', 64),
      password: this.requiredString(input.password, '密码', 256, false),
    };
  }

  private requiredString(
    value: unknown,
    label: string,
    maxLength: number,
    trim = true,
  ) {
    if (typeof value !== 'string')
      throw new BadRequestException(`${label}格式无效`);
    const normalized = trim ? value.trim() : value;
    if (!normalized) throw new BadRequestException(`${label}不能为空`);
    if (normalized.length > maxLength)
      throw new BadRequestException(`${label}不能超过 ${maxLength} 个字符`);
    return normalized;
  }

  private optionalString(value: unknown, label: string, maxLength: number) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string')
      throw new BadRequestException(`${label}格式无效`);
    const normalized = value.trim();
    if (normalized.length > maxLength)
      throw new BadRequestException(`${label}不能超过 ${maxLength} 个字符`);
    return normalized;
  }

  private consumeAttempt(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    for (const [storedKey, value] of this.attempts)
      if (value.expiresAt <= now) this.attempts.delete(storedKey);
    const attempt = this.attempts.get(key);
    if (attempt && attempt.count >= limit)
      throw new HttpException('尝试过于频繁，请稍后再试', 429);
    this.attempts.set(key, {
      count: (attempt?.count ?? 0) + 1,
      expiresAt: attempt?.expiresAt ?? now + windowMs,
    });
  }

  /** 对会话令牌做 SHA-256 摘要后再入库或查询。 */
  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  /** 将教师账号转换为可返回给前端的公开资料。 */
  private toProfile(teacher: Teacher): TeacherProfile {
    return {
      id: teacher.id,
      username: teacher.username,
      name: teacher.name,
      email: teacher.email,
      avatar: teacher.avatar,
      status: teacher.status ?? 'active',
      emailBindingRequired: isTeacherEmailUnbound(teacher.email),
    };
  }
}
