import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_COOKIE_NAME } from "@/app/api/auth-cookie";
import { GET as getFeatureAccess } from "@/app/api/feature-access/route";
import { GET as getFeatureClassrooms } from "@/app/api/feature-access/classrooms/route";

const cookiesMock = vi.hoisted(() => ({
  get: vi.fn()
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: cookiesMock.get
  }))
}));

describe("feature-access BFF routes", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("BACKEND_URL", "http://backend.local");
    vi.stubEnv("LOGIN_PROXY_SECRET", "proxy-secret");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("GET /api/feature-access", () => {
    it("returns 401 with Cache-Control: no-store when teacher cookie is absent", async () => {
      cookiesMock.get.mockReturnValue(undefined);
      const res = await getFeatureAccess(new Request("http://localhost:3000/api/feature-access"));
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects ?teacherId query parameter with 400 and never calls backend", async () => {
      cookiesMock.get.mockReturnValue({ name: AUTH_COOKIE_NAME, value: "tok-1" });
      const res = await getFeatureAccess(new Request("http://localhost:3000/api/feature-access?teacherId=other"));
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("forwards bearer token and returns backend snapshot with Cache-Control: no-store", async () => {
      cookiesMock.get.mockReturnValue({ name: AUTH_COOKIE_NAME, value: "tok-1" });
      fetchMock.mockResolvedValue(
        new Response(
          JSON.stringify({
            teacherId: "t-1",
            source: "explicit",
            version: 2,
            updatedAt: "2026-12-03T00:00:00.000Z",
            allowedFeatureKeys: ["countdown", "feedback"]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );

      const res = await getFeatureAccess(
        new Request("http://localhost:3000/api/feature-access", { headers: { "x-real-ip": "203.0.113.5" } })
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({
        teacherId: "t-1",
        version: 2,
        allowedFeatureKeys: ["countdown", "feedback"]
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://backend.local/auth/teacher/feature-access",
        expect.objectContaining({
          method: "GET",
          cache: "no-store",
          headers: expect.objectContaining({
            authorization: "Bearer tok-1",
            "x-login-proxy-secret": "proxy-secret",
            "x-login-client-ip": "203.0.113.5"
          })
        })
      );
    });

    it("clears auth cookie on 401 and 403 IP_LOGIN_BLOCKED, but keeps cookie on 403 FEATURE_ACCESS_DENIED", async () => {
      cookiesMock.get.mockReturnValue({ name: AUTH_COOKIE_NAME, value: "tok-1" });

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "登录失效" }), {
          status: 401,
          headers: { "content-type": "application/json" }
        })
      );
      const res401 = await getFeatureAccess(new Request("http://localhost:3000/api/feature-access"));
      expect(res401.status).toBe(401);
      expect(res401.headers.get("set-cookie")).toContain(`${AUTH_COOKIE_NAME}=;`);

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ code: "IP_LOGIN_BLOCKED", message: "IP 已封禁" }), {
          status: 403,
          headers: { "content-type": "application/json" }
        })
      );
      const resBlocked = await getFeatureAccess(new Request("http://localhost:3000/api/feature-access"));
      expect(resBlocked.status).toBe(403);
      expect(resBlocked.headers.get("set-cookie")).toContain(`${AUTH_COOKIE_NAME}=;`);

      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            statusCode: 403,
            code: "FEATURE_ACCESS_DENIED",
            message: "该账号暂未开通此功能，请联系系统管理员",
            featureKey: "countdown"
          }),
          { status: 403, headers: { "content-type": "application/json" } }
        )
      );
      const resFeatureDenied = await getFeatureAccess(new Request("http://localhost:3000/api/feature-access"));
      expect(resFeatureDenied.status).toBe(403);
      expect(resFeatureDenied.headers.get("set-cookie")).toBeNull();
      expect(await resFeatureDenied.json()).toMatchObject({ code: "FEATURE_ACCESS_DENIED" });
    });

    it("returns 503 with Cache-Control: no-store when backend is unreachable", async () => {
      cookiesMock.get.mockReturnValue({ name: AUTH_COOKIE_NAME, value: "tok-1" });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
      try {
        const res = await getFeatureAccess(new Request("http://localhost:3000/api/feature-access"));
        expect(res.status).toBe(503);
        expect(res.headers.get("cache-control")).toBe("no-store");
      } finally {
        errSpy.mockRestore();
      }
    });
  });

  describe("GET /api/feature-access/classrooms", () => {
    it("forwards to read-only classrooms endpoint and preserves structured 403 without clearing cookie", async () => {
      cookiesMock.get.mockReturnValue({ name: AUTH_COOKIE_NAME, value: "tok-2" });
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            statusCode: 403,
            code: "FEATURE_ACCESS_DENIED",
            message: "该账号暂未开通此功能，请联系系统管理员",
            featureKey: "task-stats"
          }),
          { status: 403, headers: { "content-type": "application/json" } }
        )
      );

      const res = await getFeatureClassrooms(new Request("http://localhost:3000/api/feature-access/classrooms"));
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await res.json()).toMatchObject({
        code: "FEATURE_ACCESS_DENIED",
        featureKey: "task-stats"
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://backend.local/auth/teacher/feature-context/classrooms",
        expect.objectContaining({ method: "GET", cache: "no-store" })
      );
    });

    it("clears auth cookie on 401 and 403 IP_LOGIN_BLOCKED", async () => {
      cookiesMock.get.mockReturnValue({ name: AUTH_COOKIE_NAME, value: "tok-2" });
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ code: "IP_LOGIN_BLOCKED", message: "禁止登录" }), {
          status: 403,
          headers: { "content-type": "application/json" }
        })
      );

      const res = await getFeatureClassrooms(new Request("http://localhost:3000/api/feature-access/classrooms"));
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie")).toContain(`${AUTH_COOKIE_NAME}=;`);
    });
  });
});
