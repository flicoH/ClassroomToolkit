import { NextResponse } from "next/server";
import { getBackendUrl } from "../../backend-url";
import { loginIpHeaders } from "../../login-ip";

/** 忘记密码发送 6 位邮箱验证码 BFF 代理，透传真实客户端 IP 用于频率与封禁校验。 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const response = await fetch(`${getBackendUrl()}/auth/teacher/forgot-password/send-code`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", ...loginIpHeaders(request) },
      body: JSON.stringify({
        email: body?.email,
        username: body?.username
      })
    });
    const data = await response.json().catch(() => ({ message: "发送验证码服务响应异常" }));
    return NextResponse.json(data, {
      status: response.status,
      headers: { "Cache-Control": "no-store" }
    });
  } catch {
    return NextResponse.json({ message: "服务器内部错误" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
