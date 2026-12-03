export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "invalid",
  "localhost",
  "local"
]);

/** 判断邮箱是否属于 RFC 2606 等示例占位域（历史未填邮箱默认生成的 @example.com）。 */
export function isPlaceholderEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf("@");
  if (atIndex <= 0) return true;
  const domain = normalized.slice(atIndex + 1);
  return (
    PLACEHOLDER_EMAIL_DOMAINS.has(domain) ||
    domain.endsWith(".example") ||
    domain.endsWith(".invalid") ||
    domain.endsWith(".localhost") ||
    domain.endsWith(".local")
  );
}

/** 校验注册或绑定邮箱输入，返回错误文案；合法返回空字符串。 */
export function validateRealEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return "请输入邮箱地址";
  if (!EMAIL_PATTERN.test(normalized)) return "请输入有效的邮箱地址";
  if (isPlaceholderEmail(normalized)) return "请输入真实有效的邮箱地址，不能使用示例占位邮箱";
  return "";
}
