import { EventEmitter } from 'node:events';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  DEFAULT_SMTP_HOST,
  DEFAULT_SMTP_PORT,
  SmtpMailerService,
  type SmtpConfig,
} from './smtp-mailer';

const TEST_QQ_USER = '123456789@qq.com';

class FakeSmtpSocket extends EventEmitter {
  readonly written: string[] = [];
  private step = 0;

  write(data: string, cb?: (err?: Error | null) => void) {
    this.written.push(data);
    cb?.(null);
    queueMicrotask(() => {
      this.step += 1;
      if (data.startsWith('EHLO')) {
        this.emit('data', '250-smtp.qq.com\r\n250 AUTH LOGIN PLAIN\r\n');
      } else if (data.startsWith('AUTH LOGIN')) {
        this.emit('data', '334 VXNlcm5hbWU6\r\n');
      } else if (this.step === 3) {
        this.emit('data', '334 UGFzc3dvcmQ6\r\n');
      } else if (this.step === 4) {
        this.emit('data', '235 Authentication successful\r\n');
      } else if (data.startsWith('MAIL FROM:')) {
        this.emit('data', '250 OK\r\n');
      } else if (data.startsWith('RCPT TO:')) {
        this.emit('data', '250 OK\r\n');
      } else if (data.startsWith('DATA')) {
        this.emit('data', '354 End data with <CR><LF>.<CR><LF>.\r\n');
      } else if (data.endsWith('\r\n.\r\n')) {
        this.emit('data', '250 OK: queued as.\r\n');
      } else if (data.startsWith('QUIT')) {
        this.emit('data', '221 Bye.\r\n');
      }
    });
    return true;
  }

  setTimeout() {
    return this;
  }
  end() {
    return this;
  }
  destroy() {
    return this;
  }
}

describe('SmtpMailerService', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('defaults to QQ Mail smtp.qq.com:465 and normalizes 16-char authorization code spaces', () => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_SECURE;
    delete process.env.SMTP_FROM;
    process.env.SMTP_USER = TEST_QQ_USER;
    process.env.SMTP_PASS = 'abcd efgh ijkl mnop';

    const mailer = new SmtpMailerService();
    const cfg = mailer.readConfig();
    expect(cfg.host).toBe(DEFAULT_SMTP_HOST);
    expect(cfg.host).toBe('smtp.qq.com');
    expect(cfg.port).toBe(DEFAULT_SMTP_PORT);
    expect(cfg.secure).toBe(true);
    expect(cfg.user).toBe(TEST_QQ_USER);
    expect(cfg.from).toBe(TEST_QQ_USER);
    expect(cfg.pass).toBe('abcdefghijklmnop');
  });

  it('fails closed with ServiceUnavailableException when SMTP_USER or SMTP_PASS is missing', async () => {
    delete process.env.SMTP_USER;
    process.env.SMTP_PASS = 'abcdefghijklmnop';
    const mailer = new SmtpMailerService();
    await expect(
      mailer.sendPasswordResetCode(
        'teacher@example.com',
        '654321',
        'alice',
        10,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    process.env.SMTP_USER = TEST_QQ_USER;
    delete process.env.SMTP_PASS;
    await expect(
      mailer.sendPasswordResetCode(
        'teacher@example.com',
        '654321',
        'alice',
        10,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('delivers UTF-8 Base64 password reset code over QQ Mail SMTPS AUTH LOGIN handshake', async () => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_FROM;
    delete process.env.SMTP_PROXY;
    process.env.SMTP_USER = TEST_QQ_USER;
    process.env.SMTP_PASS = 'test-auth-code16';
    const fakeSocket = new FakeSmtpSocket();

    class TestMailer extends SmtpMailerService {
      protected override async openConnection(_config: SmtpConfig) {
        setTimeout(() => {
          fakeSocket.emit('data', '220 newxmesmtplogicsvrsza QQ Esmtp\r\n');
        }, 0);
        return fakeSocket as never;
      }
    }

    const mailer = new TestMailer();
    await mailer.sendPasswordResetCode(
      'teacher@example.com',
      '482910',
      'alice',
      10,
    );

    expect(fakeSocket.written[0]).toBe('EHLO classroom-toolkit.local\r\n');
    expect(fakeSocket.written[1]).toBe('AUTH LOGIN\r\n');
    expect(fakeSocket.written[2]).toBe(
      `${Buffer.from(TEST_QQ_USER, 'utf8').toString('base64')}\r\n`,
    );
    expect(fakeSocket.written[3]).toBe(
      `${Buffer.from('test-auth-code16', 'utf8').toString('base64')}\r\n`,
    );
    expect(fakeSocket.written[4]).toBe(`MAIL FROM:<${TEST_QQ_USER}>\r\n`);
    expect(fakeSocket.written[5]).toBe('RCPT TO:<teacher@example.com>\r\n');
    expect(fakeSocket.written[6]).toBe('DATA\r\n');

    const dataPayload = fakeSocket.written[7]!;
    const [, bodyAndDot] = dataPayload.split('\r\n\r\n');
    const base64Body = bodyAndDot!
      .replace(/\r\n\.\r\n$/, '')
      .replace(/\r\n/g, '');
    const decodedText = Buffer.from(base64Body, 'base64').toString('utf8');
    expect(decodedText).toContain('482910');
    expect(decodedText).toContain('123456');
    expect(decodedText).toContain('alice');
  });

  it('parses RFC 5322 display-name SMTP_FROM ("ClassroomToolkit <qq-email>") for MAIL FROM and MIME From', async () => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PROXY;
    process.env.SMTP_USER = TEST_QQ_USER;
    process.env.SMTP_PASS = 'test-auth-code16';
    process.env.SMTP_FROM = `ClassroomToolkit <${TEST_QQ_USER}>`;
    const fakeSocket = new FakeSmtpSocket();

    class TestMailer extends SmtpMailerService {
      protected override async openConnection(_config: SmtpConfig) {
        setTimeout(() => {
          fakeSocket.emit('data', '220 newxmesmtplogicsvrsza QQ Esmtp\r\n');
        }, 0);
        return fakeSocket as never;
      }
    }

    const mailer = new TestMailer();
    await mailer.sendPasswordResetCode(
      'teacher@example.com',
      '123456',
      'alice',
      10,
    );

    expect(fakeSocket.written[4]).toBe(`MAIL FROM:<${TEST_QQ_USER}>\r\n`);
    const dataPayload = fakeSocket.written[7]!;
    const expectedFrom = `From: =?UTF-8?B?${Buffer.from('ClassroomToolkit', 'utf8').toString('base64')}?= <${TEST_QQ_USER}>`;
    expect(dataPayload).toContain(expectedFrom);
  });

  it('rejects mismatched SMTP_FROM on QQ Mail and malformed SMTP_FROM with ServiceUnavailableException', async () => {
    delete process.env.SMTP_HOST;
    process.env.SMTP_USER = TEST_QQ_USER;
    process.env.SMTP_PASS = 'test-auth-code16';
    process.env.SMTP_FROM = 'other@qq.com';
    const mailer = new SmtpMailerService();

    await expect(
      mailer.sendPasswordResetCode(
        'teacher@example.com',
        '123456',
        'alice',
        10,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    process.env.SMTP_FROM = 'bad\r\nBcc:evil@example.com';
    await expect(
      mailer.sendPasswordResetCode(
        'teacher@example.com',
        '123456',
        'alice',
        10,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('tunnels SMTP connection through HTTP CONNECT when SMTP_PROXY is configured', async () => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_FROM;
    process.env.SMTP_USER = TEST_QQ_USER;
    process.env.SMTP_PASS = 'test-auth-code16';
    process.env.SMTP_PROXY = 'http://127.0.0.1:1087';
    const proxyWrites: string[] = [];
    const fakeProxySocket = new EventEmitter() as EventEmitter & {
      write: (data: string, cb?: (err?: Error | null) => void) => boolean;
      setTimeout: () => unknown;
      pause: () => unknown;
      resume: () => unknown;
      end: () => unknown;
      destroy: () => unknown;
    };
    fakeProxySocket.write = (
      data: string,
      cb?: (err?: Error | null) => void,
    ) => {
      proxyWrites.push(data);
      cb?.(null);
      queueMicrotask(() => {
        fakeProxySocket.emit(
          'data',
          'HTTP/1.1 200 Connection Established\r\n\r\n',
        );
      });
      return true;
    };
    fakeProxySocket.setTimeout = () => fakeProxySocket;
    fakeProxySocket.pause = () => fakeProxySocket;
    fakeProxySocket.resume = () => fakeProxySocket;
    fakeProxySocket.end = () => fakeProxySocket;
    fakeProxySocket.destroy = () => fakeProxySocket;

    const fakeTlsSocket = new FakeSmtpSocket();
    let upgradedViaProxy = false;

    class ProxyTestMailer extends SmtpMailerService {
      protected override async openTcpSocket(host: string, port: number) {
        expect(host).toBe('127.0.0.1');
        expect(port).toBe(1087);
        return fakeProxySocket as never;
      }

      protected override async upgradeStartTls(
        socket: unknown,
        config: SmtpConfig,
      ) {
        expect(socket).toBe(fakeProxySocket);
        expect(config.host).toBe(DEFAULT_SMTP_HOST);
        upgradedViaProxy = true;
        setTimeout(() => {
          fakeTlsSocket.emit('data', '220 newxmesmtplogicsvrsza QQ Esmtp\r\n');
        }, 0);
        return fakeTlsSocket as never;
      }
    }

    const mailer = new ProxyTestMailer();
    await mailer.sendPasswordResetCode(
      'teacher@example.com',
      '654321',
      'alice',
      10,
    );

    expect(upgradedViaProxy).toBe(true);
    expect(proxyWrites[0]).toContain('CONNECT smtp.qq.com:465 HTTP/1.1\r\n');
    expect(fakeTlsSocket.written[4]).toBe(`MAIL FROM:<${TEST_QQ_USER}>\r\n`);
  });

  it('delivers email-binding 6-digit verification code via sendEmailBindCode', async () => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_FROM;
    delete process.env.SMTP_PROXY;
    process.env.SMTP_USER = TEST_QQ_USER;
    process.env.SMTP_PASS = 'test-auth-code16';
    const fakeSocket = new FakeSmtpSocket();

    class TestMailer extends SmtpMailerService {
      protected override async openConnection(_config: SmtpConfig) {
        setTimeout(() => {
          fakeSocket.emit('data', '220 newxmesmtplogicsvrsza QQ Esmtp\r\n');
        }, 0);
        return fakeSocket as never;
      }
    }

    const mailer = new TestMailer();
    await mailer.sendEmailBindCode(
      'teacher@qq.com',
      '739204',
      'legacy_user',
      10,
    );

    expect(fakeSocket.written[5]).toBe('RCPT TO:<teacher@qq.com>\r\n');
    const dataPayload = fakeSocket.written[7]!;
    const [, bodyAndDot] = dataPayload.split('\r\n\r\n');
    const base64Body = bodyAndDot!
      .replace(/\r\n\.\r\n$/, '')
      .replace(/\r\n/g, '');
    const decodedText = Buffer.from(base64Body, 'base64').toString('utf8');
    expect(decodedText).toContain('739204');
    expect(decodedText).toContain('legacy_user');
    expect(decodedText).toContain('绑定安全邮箱');
  });
});
