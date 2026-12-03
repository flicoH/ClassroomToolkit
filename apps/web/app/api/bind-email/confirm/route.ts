import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { AUTH_COOKIE_NAME, clearAuthCookie } from "../../auth-cookie";
import { getBackendUrl } from "../../backend-url";
import { loginIpHeaders } from "../../login-ip";

/** 校验 6 位邮箱验证码并完成旧账号强制邮箱绑定的 BFF 代理。 */
export async function POST(request: Request) {
  const token = (await cookies()).get(AUTH_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json({ message: "未登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const response = await fetch(`${getBackendUrl()}/auth/teacher/bind-email/confirm`, {
      method: "POST",
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...loginIpHeaders(request)
      },
      body: JSON.stringify({
        email: body?.email,
        code: body?.code
      })
    });
    const data = await response.json().catch(() => ({ message: "绑定邮箱服务响应异常" }));
    const result = NextResponse.json(data, {
      status: response.status,
      headers: { "Cache-Control": "no-store" }
    });
    if (response.status === 401 || (response.status === 403 && data?.code === "IP_LOGIN_BLOCKED")) {
      clearAuthCookie(result, request);
    }
    return result;
  } catch {
    return NextResponse.json({ message: "服务器内部错误" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
