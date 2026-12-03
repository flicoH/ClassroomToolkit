import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { AUTH_COOKIE_NAME, clearAuthCookie } from "../auth-cookie";
import { getBackendUrl } from "../backend-url";
import { loginIpHeaders } from "../login-ip";

/** 获取当前已登录教师实时资料（含 emailBindingRequired 强制绑定状态），禁止缓存。 */
export async function GET(request: Request) {
  const token = (await cookies()).get(AUTH_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json({ message: "未登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const response = await fetch(`${getBackendUrl()}/auth/teacher/me`, {
      method: "GET",
      cache: "no-store",
      headers: {
        authorization: `Bearer ${token}`,
        ...loginIpHeaders(request)
      }
    });
    const data = await response.json().catch(() => ({ message: "获取教师信息响应异常" }));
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
