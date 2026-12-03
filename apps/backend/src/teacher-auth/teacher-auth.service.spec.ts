import {
  BadRequestException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';
import { TeacherAuthService } from './teacher-auth.service';
import { Teacher, TeacherSession } from './teacher-auth.types';

describe('TeacherAuthService', () => {
  it('registers a teacher and creates a session token', async () => {
    const teachers = new Map<string, Teacher>();
    const sessions: TeacherSession[] = [];
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(false),
      findTeacherByUsername: jest
        .fn()
        .mockImplementation(async (username) => teachers.get(username)),
      saveTeacher: jest.fn().mockImplementation(async (teacher) => {
        teachers.set(teacher.username, teacher);
        return teacher;
      }),
      saveSession: jest.fn().mockImplementation(async (session) => {
        sessions.push(session);
        return session;
      }),
    };
    const service = new TeacherAuthService(database as never);

    const result = await service.register({
      username: 'teacher1',
      password: 'secret1',
      name: '王老师',
      email: 'teacher1@qq.com',
    });

    expect(result).toEqual(
      expect.objectContaining({
        id: expect.stringMatching(/^teacher-/),
        username: 'teacher1',
        name: '王老师',
        email: 'teacher1@qq.com',
        emailBindingRequired: false,
        token: expect.any(String),
      }),
    );
    expect(database.saveTeacher).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'teacher1',
        passwordHash: expect.any(String),
        passwordSalt: expect.any(String),
      }),
    );
    expect(sessions).toHaveLength(1);
  });

  it('rejects duplicated teacher usernames and duplicated or invalid emails', async () => {
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(false),
      findTeacherByUsername: jest
        .fn()
        .mockResolvedValueOnce({ id: 'teacher-1', username: 'teacher1' })
        .mockResolvedValue(undefined),
      findTeachersByEmail: jest
        .fn()
        .mockResolvedValue([
          { id: 'teacher-1', username: 'teacher1', email: 'used@qq.com' },
        ]),
    };
    const service = new TeacherAuthService(database as never);

    // 缺少或无效邮箱
    await expect(
      service.register({ username: 'teacher1', password: 'secret1' } as never),
    ).rejects.toThrow('邮箱格式无效');
    await expect(
      service.register({
        username: 'teacher1',
        password: 'secret1',
        email: 'not-an-email',
      }),
    ).rejects.toThrow('请输入有效的邮箱地址');
    await expect(
      service.register({
        username: 'teacher1',
        password: 'secret1',
        email: 'teacher1@example.com',
      }),
    ).rejects.toThrow('不能使用示例占位邮箱');

    // 用户名重复
    await expect(
      service.register({
        username: 'teacher1',
        password: 'secret1',
        email: 'new@qq.com',
      }),
    ).rejects.toThrow('用户名已存在');

    // 邮箱重复（忽略大小写）
    await expect(
      service.register({
        username: 'teacher2',
        password: 'secret1',
        email: 'Used@QQ.com',
      }),
    ).rejects.toThrow('该邮箱已被注册');
  });

  it('rejects malformed and oversized public authentication input as bad requests', async () => {
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(false),
      findTeacherByUsername: jest.fn(),
    };
    const service = new TeacherAuthService(database as never);

    await expect(
      service.login({ username: 1, password: 'secret1' } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.register({
        username: 'x'.repeat(65),
        password: 'secret1',
        email: 'teacher@qq.com',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(database.findTeacherByUsername).not.toHaveBeenCalled();
  });

  it('rate limits repeated failed logins from the same client', async () => {
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(false),
      findTeacherByUsername: jest.fn().mockResolvedValue(undefined),
    };
    const service = new TeacherAuthService(database as never);
    (
      service as unknown as {
        hashPassword: jest.Mock<Promise<string>, [string, string]>;
      }
    ).hashPassword = jest.fn().mockResolvedValue('00'.repeat(64));

    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(
        service.login(
          { username: 'missing', password: 'secret1' },
          '192.0.2.1',
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
    await expect(
      service.login(
        { username: 'another-user', password: 'secret1' },
        '192.0.2.1',
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      service.login({ username: 'missing', password: 'secret1' }, '192.0.2.1'),
    ).rejects.toMatchObject<HttpException>({ status: 429 });
  });
});

describe('IP login restrictions', () => {
  it('rejects login and registration before touching accounts or sessions', async () => {
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(true),
      findTeacherByUsername: jest.fn(),
      saveSession: jest.fn(),
    };
    const service = new TeacherAuthService(database as never);
    await expect(
      service.login({ username: 'teacher', password: 'secret1' }, '192.0.2.1'),
    ).rejects.toThrow('禁止账号登录，请联系管理员解封');
    await expect(
      service.register(
        {
          username: 'teacher',
          password: 'secret1',
          email: 'teacher@example.com',
        },
        '192.0.2.1',
      ),
    ).rejects.toThrow('禁止账号登录，请联系管理员解封');
    expect(database.findTeacherByUsername).not.toHaveBeenCalled();
    expect(database.saveSession).not.toHaveBeenCalled();
  });
});

describe('blocked active sessions', () => {
  it('revokes the current session before denying an authenticated request', async () => {
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(true),
      findSessionByToken: jest.fn().mockResolvedValue({ id: 'session-1' }),
      deleteSession: jest.fn(),
      findTeacherById: jest.fn(),
    };
    const service = new TeacherAuthService(database as never);
    await expect(
      service.authenticate('active-token', '192.0.2.1'),
    ).rejects.toMatchObject({
      response: {
        code: 'IP_LOGIN_BLOCKED',
        message: '禁止账号登录，请联系管理员解封',
      },
    });
    expect(database.deleteSession).toHaveBeenCalledWith('session-1');
    expect(database.findTeacherById).not.toHaveBeenCalled();
  });
});

describe('locked teacher accounts', () => {
  it('blocks login when teacher status is locked', async () => {
    const teacher: Teacher = {
      id: 'teacher-locked',
      username: 'locked_teacher',
      name: '锁定教师',
      email: 'locked@example.com',
      avatar: '',
      passwordHash: '',
      passwordSalt: 'salt',
      status: 'locked',
      lockedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(false),
      findTeacherByUsername: jest.fn().mockResolvedValue(teacher),
    };
    const service = new TeacherAuthService(database as never);
    (
      service as unknown as {
        verifyPassword: jest.Mock<Promise<boolean>, [string, Teacher]>;
      }
    ).verifyPassword = jest.fn().mockResolvedValue(true);

    await expect(
      service.login({ username: 'locked_teacher', password: 'secret1' }),
    ).rejects.toMatchObject({
      response: {
        code: 'TEACHER_ACCOUNT_LOCKED',
        message: '该教师账号已被锁定，无法登录，请联系管理员处理',
      },
    });
  });

  it('revokes session and rejects authentication if teacher was locked after logging in', async () => {
    const teacher: Teacher = {
      id: 'teacher-locked',
      username: 'locked_teacher',
      name: '锁定教师',
      email: 'locked@example.com',
      avatar: '',
      passwordHash: '',
      passwordSalt: 'salt',
      status: 'locked',
      lockedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(false),
      findSessionByToken: jest.fn().mockResolvedValue({
        id: 'session-locked',
        teacherId: 'teacher-locked',
        expiresAt: new Date(Date.now() + 100000).toISOString(),
      }),
      findTeacherById: jest.fn().mockResolvedValue(teacher),
      deleteSession: jest.fn().mockResolvedValue(true),
    };
    const service = new TeacherAuthService(database as never);

    await expect(service.authenticate('token-123')).rejects.toThrow(
      '该教师账号已被锁定，登录已失效',
    );
    expect(database.deleteSession).toHaveBeenCalledWith('session-locked');
  });
});

describe('forgot password email code reset and self-service password change', () => {
  function createResetHarness() {
    const teachers = new Map<string, Teacher>();
    const sessions = new Map<string, TeacherSession>();
    const codes: Array<{
      id: string;
      teacherId: string;
      email: string;
      codeHash: string;
      attempts: number;
      expiresAt: string;
      usedAt: string | null;
      createdAt: string;
    }> = [];

    const bindCodes: Array<{
      id: string;
      teacherId: string;
      email: string;
      codeHash: string;
      attempts: number;
      expiresAt: string;
      usedAt: string | null;
      createdAt: string;
    }> = [];

    const database = {
      isIpBlocked: jest.fn().mockResolvedValue(false),
      findTeacherByUsername: jest.fn(async (u: string) =>
        [...teachers.values()].find((t) => t.username === u),
      ),
      findTeacherById: jest.fn(async (id: string) => teachers.get(id)),
      findTeachersByEmail: jest.fn(async (email: string) =>
        [...teachers.values()].filter(
          (t) => t.email.toLowerCase() === email.toLowerCase(),
        ),
      ),
      saveTeacher: jest.fn(async (t: Teacher) => {
        teachers.set(t.id, t);
        return t;
      }),
      saveSession: jest.fn(async (s: TeacherSession) => {
        sessions.set(s.id, s);
        return s;
      }),
      findSessionByToken: jest.fn(async (hash: string) =>
        [...sessions.values()].find((s) => s.token === hash),
      ),
      deleteSession: jest.fn(async (id: string) => sessions.delete(id)),
      savePasswordResetCode: jest.fn(async (record) => {
        codes.push({ ...record });
        return record;
      }),
      findLatestResetCodeByTeacher: jest.fn(async (teacherId: string) => {
        const list = codes
          .filter((c) => c.teacherId === teacherId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return list[0] ? { ...list[0] } : undefined;
      }),
      incrementResetCodeAttempts: jest.fn(async (id: string) => {
        const row = codes.find((c) => c.id === id);
        if (!row) return 0;
        row.attempts += 1;
        return row.attempts;
      }),
      deletePasswordResetCode: jest.fn(async (id: string) => {
        const idx = codes.findIndex((c) => c.id === id);
        if (idx >= 0) codes.splice(idx, 1);
      }),
      completePasswordReset: jest.fn(
        async (
          teacherId: string,
          codeId: string,
          passwordHash: string,
          passwordSalt: string,
        ) => {
          const row = codes.find((c) => c.id === codeId && c.usedAt === null);
          if (!row) return false;
          row.usedAt = new Date().toISOString();
          const teacher = teachers.get(teacherId);
          if (teacher) {
            teacher.passwordHash = passwordHash;
            teacher.passwordSalt = passwordSalt;
          }
          for (const [sid, s] of sessions) {
            if (s.teacherId === teacherId) sessions.delete(sid);
          }
          return true;
        },
      ),
      updateTeacherPassword: jest.fn(
        async (
          teacherId: string,
          passwordHash: string,
          passwordSalt: string,
          keepTokenHash?: string,
        ) => {
          const teacher = teachers.get(teacherId);
          if (teacher) {
            teacher.passwordHash = passwordHash;
            teacher.passwordSalt = passwordSalt;
          }
          for (const [sid, s] of sessions) {
            if (s.teacherId === teacherId && s.token !== keepTokenHash) {
              sessions.delete(sid);
            }
          }
        },
      ),
      saveEmailBindCode: jest.fn(async (record) => {
        bindCodes.push({ ...record });
        return record;
      }),
      findLatestEmailBindCodeByTeacher: jest.fn(async (teacherId: string) => {
        const list = bindCodes
          .filter((c) => c.teacherId === teacherId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return list[0] ? { ...list[0] } : undefined;
      }),
      incrementEmailBindCodeAttempts: jest.fn(async (id: string) => {
        const row = bindCodes.find((c) => c.id === id);
        if (!row) return 0;
        row.attempts += 1;
        return row.attempts;
      }),
      deleteEmailBindCode: jest.fn(async (id: string) => {
        const idx = bindCodes.findIndex((c) => c.id === id);
        if (idx >= 0) bindCodes.splice(idx, 1);
      }),
      completeEmailBinding: jest.fn(
        async (teacherId: string, codeId: string, email: string) => {
          const normalized = email.trim().toLowerCase();
          const conflict = [...teachers.values()].find(
            (t) => t.id !== teacherId && t.email.toLowerCase() === normalized,
          );
          if (conflict) return 'email_taken' as const;
          const row = bindCodes.find(
            (c) =>
              c.id === codeId &&
              c.teacherId === teacherId &&
              c.email === normalized &&
              c.usedAt === null,
          );
          if (!row) return 'already_used' as const;
          row.usedAt = new Date().toISOString();
          const teacher = teachers.get(teacherId);
          if (teacher) teacher.email = normalized;
          return 'ok' as const;
        },
      ),
    };

    const mailer = {
      sendPasswordResetCode: jest.fn().mockResolvedValue(undefined),
      sendEmailBindCode: jest.fn().mockResolvedValue(undefined),
    };
    const service = new TeacherAuthService(
      database as never,
      undefined,
      mailer as never,
    );
    return { service, database, mailer, teachers, sessions, codes, bindCodes };
  }

  it('sends a 6-digit code via mailer, enforces cooldown, resets password to 123456, revokes sessions, and allows changing password', async () => {
    const { service, mailer, sessions, codes } = createResetHarness();
    const registered = await service.register({
      username: 'alice',
      password: 'old-password',
      name: '爱丽丝',
      email: 'Alice@QQ.com',
    });
    expect(registered.email).toBe('alice@qq.com');
    expect(registered.emailBindingRequired).toBe(false);
    expect(sessions.size).toBe(1);

    // 发送验证码
    const sendRes = await service.sendPasswordResetCode(
      { email: 'ALICE@qq.com' },
      '192.0.2.10',
    );
    expect(sendRes).toMatchObject({
      sent: true,
      cooldownSeconds: 60,
      expiresInMinutes: 10,
    });
    expect(mailer.sendPasswordResetCode).toHaveBeenCalledTimes(1);
    const [sentEmail, sentCode, sentUsername, sentTtl] = mailer
      .sendPasswordResetCode.mock.calls[0] as [string, string, string, number];
    expect(sentEmail).toBe('alice@qq.com');
    expect(sentCode).toMatch(/^\d{6}$/);
    expect(sentUsername).toBe('alice');
    expect(sentTtl).toBe(10);
    // 数据库中只保存哈希不存明文
    expect(codes[0]?.codeHash).not.toBe(sentCode);

    // 60 秒冷却内重复发送返回 429
    await expect(
      service.sendPasswordResetCode({ email: 'alice@qq.com' }, '192.0.2.10'),
    ).rejects.toMatchObject({ status: 429 });

    // 错误验证码被拒绝并累计尝试次数
    const wrongCode = sentCode === '000000' ? '111111' : '000000';
    await expect(
      service.resetPasswordWithCode(
        { email: 'alice@qq.com', code: wrongCode },
        '192.0.2.10',
      ),
    ).rejects.toThrow('验证码错误');
    expect(codes[0]?.attempts).toBe(1);

    // 正确验证码重置密码为 123456，注销既有会话，并提示用户自行修改密码
    const resetRes = await service.resetPasswordWithCode(
      { email: 'alice@qq.com', code: sentCode },
      '192.0.2.10',
    );
    expect(resetRes).toEqual({
      reset: true,
      username: 'alice',
      message: '密码已重置为 123456，请立即登录并自行修改密码',
    });
    expect(sessions.size).toBe(0);

    // 重放同一验证码被拒绝
    await expect(
      service.resetPasswordWithCode(
        { email: 'alice@qq.com', code: sentCode },
        '192.0.2.10',
      ),
    ).rejects.toThrow('验证码无效或已过期');

    // 使用 123456 成功登录，旧密码失效
    await expect(
      service.login({ username: 'alice', password: 'old-password' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    const loginAfterReset = await service.login({
      username: 'alice',
      password: '123456',
    });
    expect(loginAfterReset.username).toBe('alice');

    // 再登录第二个设备会话，验证修改密码后保留当前会话并注销其他会话
    await service.login({ username: 'alice', password: '123456' });
    expect(sessions.size).toBe(2);

    await expect(
      service.changePassword(
        registered.id,
        { currentPassword: 'wrong', newPassword: 'new-strong-password' },
        loginAfterReset.token,
      ),
    ).rejects.toThrow('当前密码不正确');

    const changed = await service.changePassword(
      registered.id,
      { currentPassword: '123456', newPassword: 'new-strong-password' },
      loginAfterReset.token,
    );
    expect(changed).toEqual({ changed: true, message: '密码修改成功' });
    expect(sessions.size).toBe(1);
    await expect(
      service.authenticate(loginAfterReset.token),
    ).resolves.toMatchObject({ username: 'alice' });
    await expect(
      service.login({ username: 'alice', password: 'new-strong-password' }),
    ).resolves.toMatchObject({ username: 'alice' });
  });

  it('cleans up saved code when SMTP delivery fails and invalidates code after 5 wrong guesses', async () => {
    const { service, mailer, codes } = createResetHarness();
    await service.register({
      username: 'bob',
      password: 'password1',
      email: 'bob@qq.com',
    });

    mailer.sendPasswordResetCode.mockRejectedValueOnce(new Error('SMTP down'));
    await expect(
      service.sendPasswordResetCode({ email: 'bob@qq.com' }),
    ).rejects.toThrow('SMTP down');
    expect(codes).toHaveLength(0);

    // 恢复发信后连续 5 次输错验证码即作废
    await service.sendPasswordResetCode({ email: 'bob@qq.com' });
    const realCode = mailer.sendPasswordResetCode.mock.calls[1]?.[1] as string;
    const wrongCode = realCode === '999999' ? '888888' : '999999';
    for (let i = 0; i < 4; i++) {
      await expect(
        service.resetPasswordWithCode({
          email: 'bob@qq.com',
          code: wrongCode,
        }),
      ).rejects.toThrow('验证码错误');
    }
    await expect(
      service.resetPasswordWithCode({
        email: 'bob@qq.com',
        code: wrongCode,
      }),
    ).rejects.toThrow('验证码错误次数过多');
    // 即使随后输入正确验证码也不再接受
    await expect(
      service.resetPasswordWithCode({
        email: 'bob@qq.com',
        code: realCode,
      }),
    ).rejects.toThrow('验证码无效或已过期');
  });

  it('surfaces ServiceUnavailableException when reset-code table migration has not been run yet', async () => {
    const { service, database } = createResetHarness();
    await service.register({
      username: 'unmigrated',
      password: 'password123',
      email: 'unmigrated@qq.com',
    });
    const missingTableError = Object.assign(
      new Error(
        "Table 'classroom_toolkit.teacher_password_reset_codes' doesn't exist",
      ),
      { code: 'ER_NO_SUCH_TABLE', errno: 1146 },
    );
    database.findLatestResetCodeByTeacher.mockRejectedValueOnce(
      missingTableError,
    );

    await expect(
      service.sendPasswordResetCode({ email: 'unmigrated@qq.com' }),
    ).rejects.toThrow('数据库迁移');
  });

  it('detects legacy unbound teachers and enforces 6-digit verification code binding end-to-end', async () => {
    const { service, database, mailer, teachers, bindCodes } =
      createResetHarness();

    // 已绑定真实邮箱的账号（被占用的邮箱）
    const existing = await service.register({
      username: 'existing_bound',
      password: 'password123',
      email: 'occupied@qq.com',
    });
    expect(existing.emailBindingRequired).toBe(false);

    // 模拟历史旧账号：注册时未填邮箱，库中为 `${username}@example.com`
    const legacyTemp = await service.register({
      username: 'legacy_teacher',
      password: 'legacy-password',
      name: '陈老师',
      email: 'temp-init@qq.com',
    });
    const storedLegacy = teachers.get(legacyTemp.id)!;
    storedLegacy.email = 'legacy_teacher@example.com';

    // 登录与 me 均标记 emailBindingRequired: true
    const loggedIn = await service.login({
      username: 'legacy_teacher',
      password: 'legacy-password',
    });
    expect(loggedIn.emailBindingRequired).toBe(true);
    const meBefore = await service.authenticate(loggedIn.token);
    expect(meBefore.emailBindingRequired).toBe(true);

    // 拒绝绑定占位邮箱或已被他人占用的邮箱
    await expect(
      service.sendBindEmailCode(legacyTemp.id, {
        email: 'fake@example.com',
      }),
    ).rejects.toThrow('不能使用示例占位邮箱');
    await expect(
      service.sendBindEmailCode(legacyTemp.id, {
        email: 'OCCUPIED@qq.com',
      }),
    ).rejects.toThrow('已被其他账号绑定');

    // 已绑定邮箱的账号不可重复调用绑定接口
    await expect(
      service.sendBindEmailCode(existing.id, { email: 'another@qq.com' }),
    ).rejects.toThrow('无需重复绑定');

    // 缺表异常给出 503 迁移提示
    database.findLatestEmailBindCodeByTeacher.mockRejectedValueOnce(
      Object.assign(new Error('missing table'), {
        code: 'ER_NO_SUCH_TABLE',
        errno: 1146,
      }),
    );
    await expect(
      service.sendBindEmailCode(legacyTemp.id, { email: 'chen@qq.com' }),
    ).rejects.toThrow('数据库迁移');

    // SMTP 失败自动清理验证码记录不阻塞重试
    mailer.sendEmailBindCode.mockRejectedValueOnce(new Error('SMTP down'));
    await expect(
      service.sendBindEmailCode(legacyTemp.id, { email: 'chen@qq.com' }),
    ).rejects.toThrow('SMTP down');
    expect(bindCodes).toHaveLength(0);

    // 正常发送绑定验证码
    const sendRes = await service.sendBindEmailCode(
      legacyTemp.id,
      { email: 'Chen@QQ.com' },
      '192.0.2.20',
    );
    expect(sendRes).toMatchObject({
      sent: true,
      email: 'chen@qq.com',
      cooldownSeconds: 60,
      expiresInMinutes: 10,
    });
    const [targetEmail, bindCode, targetUser, ttl] = mailer.sendEmailBindCode
      .mock.calls[1] as [string, string, string, number];
    expect(targetEmail).toBe('chen@qq.com');
    expect(bindCode).toMatch(/^\d{6}$/);
    expect(targetUser).toBe('legacy_teacher');
    expect(ttl).toBe(10);

    // 60 秒冷却期内拒绝重复发送
    await expect(
      service.sendBindEmailCode(legacyTemp.id, { email: 'chen@qq.com' }),
    ).rejects.toMatchObject({ status: 429 });

    // 不能拿发给 chen@qq.com 的验证码去绑定另一个邮箱
    await expect(
      service.confirmBindEmail(legacyTemp.id, {
        email: 'other@qq.com',
        code: bindCode,
      }),
    ).rejects.toThrow('验证码无效或已过期');

    // 错误验证码被拒绝
    const wrongCode = bindCode === '000000' ? '111111' : '000000';
    await expect(
      service.confirmBindEmail(legacyTemp.id, {
        email: 'chen@qq.com',
        code: wrongCode,
      }),
    ).rejects.toThrow('验证码错误');

    // 正确验证码完成绑定，返回最新资料且 emailBindingRequired=false
    const bound = await service.confirmBindEmail(legacyTemp.id, {
      email: 'Chen@QQ.com',
      code: bindCode,
    });
    expect(bound).toMatchObject({
      id: legacyTemp.id,
      username: 'legacy_teacher',
      email: 'chen@qq.com',
      emailBindingRequired: false,
      message: '邮箱绑定成功',
    });

    // 绑定后再次 authenticate / login 不再要求绑定，且可用该邮箱找回密码
    const meAfter = await service.authenticate(loggedIn.token);
    expect(meAfter.email).toBe('chen@qq.com');
    expect(meAfter.emailBindingRequired).toBe(false);

    // 绑定后不可重复绑定
    await expect(
      service.confirmBindEmail(legacyTemp.id, {
        email: 'chen@qq.com',
        code: bindCode,
      }),
    ).rejects.toThrow('无需重复绑定');
  });
});
