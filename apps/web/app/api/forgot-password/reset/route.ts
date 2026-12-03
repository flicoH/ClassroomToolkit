import { NextResponse } from "next/server";
import { getBackendUrl } from "../../backend-url";
import { loginIpHeaders } from "../../login-ip";

/** 忘记密码校验 6 位验证码并重置密码为 123456 的 BFF 代理。 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const response = await fetch(`${getBackendUrl()}/auth/teacher/forgot-password/reset`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", ...loginIpHeaders(request) },
      body: JSON.stringify({
        email: body?.email,
        code: body?.code,
        username: body?.username
      })
    });
    const data = await response.json().catch(() => ({ message: "重置密码服务响应异常" }));
    return NextResponse.json(data, {
      status: response.status,
      headers: { "Cache-Control": "no-store" }
    });
  } catch {
    return NextResponse.json({ message: "服务器内部错误" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
