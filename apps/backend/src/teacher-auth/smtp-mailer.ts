import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';

export const DEFAULT_SMTP_HOST = 'smtp.qq.com';
export const DEFAULT_SMTP_PORT = 465;
const DEFAULT_SMTP_TIMEOUT_MS = 15_000;

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  proxy?: string;
  timeoutMs: number;
}

export interface SmtpMailMessage {
  to: string;
  subject: string;
  text: string;
}

interface ParsedMailbox {
  displayName: string;
  address: string;
}

type DuplexSocket = net.Socket | tls.TLSSocket;

const DEFAULT_DISPLAY_NAME = '课堂小工具';

function sanitizeHeaderAddress(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n<>]/.test(trimmed) || !trimmed.includes('@')) {
    throw new Error('邮箱地址格式无效或包含非法字符');
  }
  return trimmed;
}

/**
 * 解析发件人配置，兼容纯邮箱（hqjllwm520@gmail.com）与 RFC 5322 带显示名格式
 * （ClassroomToolkit <hqjllwm520@gmail.com>），同时拒绝换行符防止邮件头注入。
 */
function parseFromMailbox(value: string): ParsedMailbox {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw new Error('发件人配置包含非法控制字符');
  }
  const match = /^(.*?)<([^<>]+)>$/.exec(trimmed);
  if (match) {
    const rawName = (match[1] ?? '')
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    return {
      displayName: rawName || DEFAULT_DISPLAY_NAME,
      address: sanitizeHeaderAddress(match[2] ?? ''),
    };
  }
  return {
    displayName: DEFAULT_DISPLAY_NAME,
    address: sanitizeHeaderAddress(trimmed),
  };
}

function encodeBase64Lines(text: string): string {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

function encodeMimeHeader(value: string): string {
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/**
 * 零外部依赖的 RFC 5321 SMTP(S) 客户端，默认对接 QQ 邮箱 (`smtp.qq.com:465`)。
 * - 支持隐式 TLS（465）与 STARTTLS（587）+ AUTH LOGIN；
 * - 凭据仅从环境变量 SMTP_USER / SMTP_PASS 读取，严禁硬编码或写入日志。
 */
@Injectable()
export class SmtpMailerService {
  private readonly logger = new Logger(SmtpMailerService.name);

  readConfig(): SmtpConfig {
    const host = (process.env.SMTP_HOST || DEFAULT_SMTP_HOST).trim();
    const portRaw = Number(process.env.SMTP_PORT || DEFAULT_SMTP_PORT);
    const port =
      Number.isInteger(portRaw) && portRaw > 0 && portRaw <= 65535
        ? portRaw
        : DEFAULT_SMTP_PORT;
    const secureEnv = (process.env.SMTP_SECURE || '').trim().toLowerCase();
    const secure =
      secureEnv === 'true'
        ? true
        : secureEnv === 'false'
          ? false
          : port === 465;
    const user = (process.env.SMTP_USER || '').trim();
    const rawPass = (process.env.SMTP_PASS || '').trim();
    // QQ 邮箱授权码与 Google 应用专用密码均为 16 位无空格字符串，复制粘贴时自动去除内部空白。
    const strippedPass = rawPass.replace(/\s+/g, '');
    const lowerHost = host.toLowerCase();
    const pass =
      (lowerHost.includes('qq.com') || lowerHost.includes('gmail.com')) &&
      strippedPass.length === 16
        ? strippedPass
        : rawPass;
    const from = (process.env.SMTP_FROM || user).trim();
    const proxy = (process.env.SMTP_PROXY || '').trim() || undefined;
    const timeoutRaw = Number(
      process.env.SMTP_TIMEOUT_MS || DEFAULT_SMTP_TIMEOUT_MS,
    );
    const timeoutMs =
      Number.isFinite(timeoutRaw) && timeoutRaw >= 2000 && timeoutRaw <= 60_000
        ? Math.floor(timeoutRaw)
        : DEFAULT_SMTP_TIMEOUT_MS;
    return { host, port, secure, user, pass, from, proxy, timeoutMs };
  }

  /** 向指定邮箱发送 6 位找回密码验证码。 */
  async sendPasswordResetCode(
    toEmail: string,
    code: string,
    username: string,
    ttlMinutes: number,
  ): Promise<void> {
    const subject = '【课堂小工具】找回密码验证码';
    const text = [
      `您好，您正在为教师账号（${username}）申请重置密码。`,
      '',
      `您的 6 位数字验证码为：${code}`,
      `验证码将在 ${ttlMinutes} 分钟内有效，请勿向他人泄露。`,
      '',
      '验证通过后，系统会将密码重置为 123456，请您使用新密码登录后尽快在左下角「开始 → 修改密码」中自行修改密码。',
      '如非本人操作，请忽略此邮件。',
    ].join('\n');

    await this.sendMail({ to: toEmail, subject, text });
  }

  /** 向指定邮箱发送旧账号强制绑定邮箱的 6 位数字验证码。 */
  async sendEmailBindCode(
    toEmail: string,
    code: string,
    username: string,
    ttlMinutes: number,
  ): Promise<void> {
    const subject = '【课堂小工具】绑定邮箱验证码';
    const text = [
      `您好，您正在为教师账号（${username}）绑定安全邮箱。`,
      '',
      `您的 6 位数字验证码为：${code}`,
      `验证码将在 ${ttlMinutes} 分钟内有效，请勿向他人泄露。`,
      '',
      '完成邮箱绑定后，该邮箱将用于后续找回密码等账号安全操作。',
      '如非本人操作，请忽略此邮件。',
    ].join('\n');

    await this.sendMail({ to: toEmail, subject, text });
  }

  /** 通过 SMTP(S) 发送纯文本 UTF-8 邮件。 */
  async sendMail(message: SmtpMailMessage): Promise<void> {
    const config = this.readConfig();
    if (!config.user || !config.pass) {
      this.logger.error(
        'SMTP_USER 或 SMTP_PASS 未配置，无法发送找回密码验证码邮件',
      );
      throw new ServiceUnavailableException(
        '邮件服务尚未配置（缺少 SMTP_USER 或 SMTP_PASS），请联系系统管理员',
      );
    }

    try {
      const fromMailbox = parseFromMailbox(config.from);
      if (
        config.host.toLowerCase().includes('qq.com') &&
        fromMailbox.address.toLowerCase() !== config.user.toLowerCase()
      ) {
        throw new Error(
          'QQ 邮箱要求 SMTP_FROM 中的发件人邮箱与 SMTP_USER 保持一致',
        );
      }
      const toAddress = sanitizeHeaderAddress(message.to);
      await this.deliverViaSocket(config, fromMailbox, toAddress, message);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      this.logger.error(
        `SMTP 发信失败 [host=${config.host}:${config.port}, user=${config.user}]`,
        error instanceof Error ? error.message : String(error),
      );
      throw new ServiceUnavailableException(
        '验证码邮件发送失败，请稍后重试或联系系统管理员检查邮件配置',
      );
    }
  }

  /** 建立纯 TCP 连接，供直连（587）或 HTTP CONNECT 代理隧道复用，并允许单测注入替身。 */
  protected openTcpSocket(
    host: string,
    port: number,
    timeoutMs: number,
  ): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const onError = (err: Error) => {
        socket.destroy();
        reject(err);
      };
      socket.once('error', onError);
      socket.once('connect', () => {
        socket.removeListener('error', onError);
        if (typeof socket.pause === 'function') socket.pause();
        resolve(socket);
      });
      socket.setTimeout(timeoutMs, () => {
        socket.destroy(new Error('SMTP TCP 连接超时'));
      });
    });
  }

  /** 允许单测注入自定义连接工厂，验证完整 SMTP 状态机而不访问外网。 */
  protected async openConnection(config: SmtpConfig): Promise<DuplexSocket> {
    if (config.proxy) {
      return this.tunnelViaHttpProxy(config.proxy, config);
    }
    if (!config.secure) {
      return this.openTcpSocket(config.host, config.port, config.timeoutMs);
    }
    return new Promise((resolve, reject) => {
      const socket: DuplexSocket = tls.connect({
        host: config.host,
        port: config.port,
        servername: config.host,
      });

      const onError = (err: Error) => {
        socket.destroy();
        reject(err);
      };
      socket.once('error', onError);
      socket.once('secureConnect', () => {
        socket.removeListener('error', onError);
        // 暂缓流消费，待响应解析器绑定 data 监听后再恢复，避免丢失 220 欢迎帧。
        if (typeof socket.pause === 'function') socket.pause();
        resolve(socket);
      });
      socket.setTimeout(config.timeoutMs, () => {
        socket.destroy(new Error('SMTP 连接超时'));
      });
    });
  }

  /** 通过本地/企业 HTTP CONNECT 代理建立到 SMTP 服务器的隧道（适用于无法直连 smtp.gmail.com 的网络）。 */
  private async tunnelViaHttpProxy(
    proxyUrlRaw: string,
    config: SmtpConfig,
  ): Promise<DuplexSocket> {
    let parsed: URL;
    try {
      parsed = new URL(proxyUrlRaw);
    } catch {
      throw new Error('SMTP_PROXY 格式无效，应为 http://host:port');
    }
    if (parsed.protocol !== 'http:') {
      throw new Error('SMTP_PROXY 仅支持 http:// 代理地址');
    }
    const proxyHost = parsed.hostname;
    const proxyPort = parsed.port ? Number(parsed.port) : 80;
    if (!proxyHost || !Number.isInteger(proxyPort) || proxyPort <= 0) {
      throw new Error('SMTP_PROXY 主机或端口无效');
    }

    const socket = await this.openTcpSocket(
      proxyHost,
      proxyPort,
      config.timeoutMs,
    );

    const authority = `${config.host}:${config.port}`;
    const headers = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
    if (parsed.username || parsed.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
        'utf8',
      ).toString('base64');
      headers.push(`Proxy-Authorization: Basic ${auth}`);
    }
    headers.push('', '');

    await new Promise<void>((resolve, reject) => {
      let headerBuf = Buffer.alloc(0);
      const timer = setTimeout(() => {
        cleanup();
        socket.destroy();
        reject(new Error('SMTP 代理 CONNECT 握手超时'));
      }, config.timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        socket.removeListener('data', onData);
        socket.removeListener('error', onError);
        socket.removeListener('close', onClose);
      };

      const onError = (err: Error) => {
        cleanup();
        socket.destroy();
        reject(err);
      };

      const onClose = () => {
        cleanup();
        reject(new Error('SMTP 代理连接提前关闭'));
      };

      const onData = (chunk: Buffer | string) => {
        const buf =
          typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        headerBuf = Buffer.concat([headerBuf, buf]);
        const endIdx = headerBuf.indexOf('\r\n\r\n');
        if (endIdx === -1) {
          if (headerBuf.length > 8192) {
            cleanup();
            socket.destroy();
            reject(new Error('SMTP 代理响应头过大'));
          }
          return;
        }
        cleanup();
        if (typeof socket.pause === 'function') socket.pause();
        const statusLine = headerBuf
          .subarray(0, endIdx)
          .toString('utf8')
          .split('\r\n')[0];
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine || '')) {
          socket.destroy();
          reject(new Error(`SMTP 代理拒绝 CONNECT 隧道: ${statusLine}`));
          return;
        }
        const remainder = headerBuf.subarray(endIdx + 4);
        if (remainder.length > 0 && typeof socket.unshift === 'function') {
          socket.unshift(remainder);
        }
        resolve();
      };

      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
      if (typeof socket.resume === 'function') socket.resume();
      socket.write(headers.join('\r\n'), (err) => {
        if (err) onError(err);
      });
    });

    return config.secure ? this.upgradeStartTls(socket, config) : socket;
  }

  protected upgradeStartTls(
    socket: DuplexSocket,
    config: SmtpConfig,
  ): Promise<DuplexSocket> {
    return new Promise((resolve, reject) => {
      const secureSocket = tls.connect({
        socket,
        servername: config.host,
      });
      const onError = (err: Error) => {
        secureSocket.destroy();
        reject(err);
      };
      secureSocket.once('error', onError);
      secureSocket.once('secureConnect', () => {
        secureSocket.removeListener('error', onError);
        if (typeof secureSocket.pause === 'function') secureSocket.pause();
        resolve(secureSocket);
      });
      secureSocket.setTimeout(config.timeoutMs, () => {
        secureSocket.destroy(new Error('SMTP STARTTLS 握手超时'));
      });
    });
  }

  private async deliverViaSocket(
    config: SmtpConfig,
    fromMailbox: ParsedMailbox,
    toAddress: string,
    message: SmtpMailMessage,
  ): Promise<void> {
    let socket = await this.openConnection(config);
    let reader = this.createResponseReader(socket, config.timeoutMs);

    const sendCommand = async (
      command: string,
      expectedCodes: number[],
    ): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        socket.write(`${command}\r\n`, (err) =>
          err ? reject(err) : resolve(),
        );
      });
      const reply = await reader.readResponse();
      if (!expectedCodes.includes(reply.code)) {
        throw new Error(
          `SMTP 指令失败 (code=${reply.code}): ${reply.text.slice(0, 160)}`,
        );
      }
    };

    try {
      const greeting = await reader.readResponse();
      if (greeting.code !== 220) {
        throw new Error(`SMTP 欢迎响应异常 (code=${greeting.code})`);
      }

      await sendCommand('EHLO classroom-toolkit.local', [250]);

      if (!config.secure) {
        await sendCommand('STARTTLS', [220]);
        reader.detach();
        socket = await this.upgradeStartTls(socket, config);
        reader = this.createResponseReader(socket, config.timeoutMs);
        await sendCommand('EHLO classroom-toolkit.local', [250]);
      }

      await sendCommand('AUTH LOGIN', [334]);
      await sendCommand(
        Buffer.from(config.user, 'utf8').toString('base64'),
        [334],
      );
      await sendCommand(
        Buffer.from(config.pass, 'utf8').toString('base64'),
        [235],
      );

      await sendCommand(`MAIL FROM:<${fromMailbox.address}>`, [250]);
      await sendCommand(`RCPT TO:<${toAddress}>`, [250, 251]);
      await sendCommand('DATA', [354]);

      const domain =
        fromMailbox.address.split('@')[1] || 'classroom-toolkit.local';
      const mimeBody = [
        `From: ${encodeMimeHeader(fromMailbox.displayName)} <${fromMailbox.address}>`,
        `To: <${toAddress}>`,
        `Subject: ${encodeMimeHeader(message.subject)}`,
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${randomUUID()}@${domain}>`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        encodeBase64Lines(message.text),
        '.',
      ].join('\r\n');

      await sendCommand(mimeBody, [250]);
      await sendCommand('QUIT', [221]).catch(() => undefined);
    } finally {
      reader.detach();
      socket.end();
      socket.destroy();
    }
  }

  private createResponseReader(socket: DuplexSocket, timeoutMs: number) {
    let buffer = '';
    const queue: Array<{ code: number; text: string }> = [];
    let pending: {
      resolve: (value: { code: number; text: string }) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    } | null = null;
    let fatalError: Error | null = null;

    const flush = () => {
      if (pending && fatalError) {
        const current = pending;
        pending = null;
        clearTimeout(current.timer);
        current.reject(fatalError);
        return;
      }
      if (pending && queue.length) {
        const current = pending;
        pending = null;
        clearTimeout(current.timer);
        current.resolve(queue.shift()!);
      }
    };

    const lines: string[] = [];
    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        lines.push(line);
        // RFC 5321：多行响应以 "XYZ-" 续行，最后一行是 "XYZ " 或 "XYZ"
        const match = /^(\d{3})([ -]|$)/.exec(line);
        if (match && match[2] !== '-') {
          queue.push({ code: Number(match[1]), text: lines.join('\n') });
          lines.length = 0;
          flush();
        }
        idx = buffer.indexOf('\n');
      }
    };

    const onError = (err: Error) => {
      fatalError = err;
      flush();
    };

    const onClose = () => {
      if (!fatalError) fatalError = new Error('SMTP 连接已提前关闭');
      flush();
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    if (typeof socket.resume === 'function') socket.resume();

    return {
      readResponse(): Promise<{ code: number; text: string }> {
        if (queue.length) return Promise.resolve(queue.shift()!);
        if (fatalError) return Promise.reject(fatalError);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending = null;
            reject(new Error('SMTP 响应超时'));
          }, timeoutMs);
          pending = { resolve, reject, timer };
        });
      },
      detach() {
        socket.removeListener('data', onData);
        socket.removeListener('error', onError);
        socket.removeListener('close', onClose);
        if (pending) {
          clearTimeout(pending.timer);
          pending = null;
        }
      },
    };
  }
}
