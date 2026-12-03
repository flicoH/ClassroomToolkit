import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { AUTH_COOKIE_NAME, clearAuthCookie } from "../../auth-cookie";
import { getBackendUrl } from "../../backend-url";
import { loginIpHeaders } from "../../login-ip";

/** 为任务统计、座位表、宠物积分转发最小只读班级名册接口，保留结构化 403 且不清 Cookie。 */
export async function GET(request: Request) {
  const token = (await cookies()).get(AUTH_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json({ message: "未登录" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const response = await fetch(`${getBackendUrl()}/auth/teacher/feature-context/classrooms`, {
      method: "GET",
      cache: "no-store",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...loginIpHeaders(request)
      }
    });
    const data = await response.json().catch(() => ({ message: "接口响应异常" }));
    const result = NextResponse.json(data, {
      status: response.status,
      headers: { "Cache-Control": "no-store" }
    });
    if (response.status === 401 || (response.status === 403 && data?.code === "IP_LOGIN_BLOCKED")) {
      clearAuthCookie(result, request);
    }
    return result;
  } catch (error) {
    console.error("[feature-access/classrooms] Proxy failed:", error);
    return NextResponse.json(
      { message: "后端服务连接失败" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
