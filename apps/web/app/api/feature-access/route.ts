import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { AUTH_COOKIE_NAME, clearAuthCookie } from "../auth-cookie";
import { getBackendUrl } from "../backend-url";
import { loginIpHeaders } from "../login-ip";

/** 读取当前登录教师的功能权限快照；禁用共享缓存，且拒绝外部指定 teacherId。 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  if (url.searchParams.has("teacherId")) {
    return NextResponse.json(
      { message: "不支持指定 teacherId 查询参数" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const token = (await cookies()).get(AUTH_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json({ message: "未登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const response = await fetch(`${getBackendUrl()}/auth/teacher/feature-access`, {
      method: "GET",
      cache: "no-store",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...loginIpHeaders(request)
      }
    });
    const data = await response.json().catch(() => ({ message: "权限服务响应异常" }));
    const result = NextResponse.json(data, {
      status: response.status,
      headers: { "Cache-Control": "no-store" }
    });
    if (response.status === 401 || (response.status === 403 && data?.code === "IP_LOGIN_BLOCKED")) {
      clearAuthCookie(result, request);
    }
    return result;
  } catch (error) {
    console.error("[feature-access] Failed to fetch teacher feature access:", error);
    return NextResponse.json(
      { message: "权限服务暂不可用，请稍后重试" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}
