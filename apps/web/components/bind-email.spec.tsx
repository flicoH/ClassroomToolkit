import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import toast from "react-hot-toast";
import { AUTH_COOKIE_NAME } from "@/app/api/auth-cookie";
import { GET as meRoute } from "@/app/api/me/route";
import { POST as bindSendCodeRoute } from "@/app/api/bind-email/send-code/route";
import { POST as bindConfirmRoute } from "@/app/api/bind-email/confirm/route";
import { BindEmailModal } from "@/components/BindEmailModal";
import { UserPanel } from "@/components/UserPanel";
import request from "@/lib/request";
import { useAuthStore } from "@/store/authStore";

const routerMock = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn()
}));
const cookiesMock = vi.hoisted(() => ({
  get: vi.fn()
}));

vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() }
}));
vi.mock("next/navigation", () => ({
  useRouter: () => routerMock
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: cookiesMock.get }))
}));

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Legacy teacher mandatory email binding modal, BFF routes and 403 guard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    useAuthStore.setState({
      user: {
        id: "teacher-legacy",
        username: "legacy_chen",
        name: "陈老师",
        email: "legacy_chen@example.com",
        emailBindingRequired: true
      },
      isLoading: false
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("enforces email verification code binding in BindEmailModal and updates authStore on success", async () => {
    const postSpy = vi.spyOn(request, "post");

    await act(async () => {
      root.render(<BindEmailModal open={true} />);
    });

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.textContent).toContain("请先绑定您的真实邮箱");
    expect(container.textContent).toContain("陈老师");

    const emailInput = container.querySelector<HTMLInputElement>("#bind-email-input")!;
    const codeInput = container.querySelector<HTMLInputElement>("#bind-email-code-input")!;
    const sendBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("获取验证码"))!;
    const form = container.querySelector("form")!;

    // 拒绝占位邮箱 @example.com
    await act(async () => {
      setInputValue(emailInput, "legacy_chen@example.com");
    });
    await act(async () => {
      sendBtn.click();
    });
    expect(postSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("不能使用示例占位邮箱");

    // 发送验证码成功
    postSpy.mockResolvedValueOnce({
      sent: true,
      email: "chen@qq.com",
      cooldownSeconds: 60,
      message: "验证码已发送至 chen@qq.com，请在 10 分钟内完成绑定"
    } as never);

    await act(async () => {
      setInputValue(emailInput, "Chen@QQ.com");
    });
    await act(async () => {
      sendBtn.click();
    });
    expect(postSpy).toHaveBeenCalledWith("/api/bind-email/send-code", {
      email: "chen@qq.com"
    });
    expect(container.textContent).toContain("验证码已发送至 chen@qq.com");

    // 验证码不足 6 位拦截
    await act(async () => {
      setInputValue(codeInput, "123");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain("6 位数字验证码");

    // 提交 6 位验证码完成绑定
    postSpy.mockResolvedValueOnce({
      id: "teacher-legacy",
      username: "legacy_chen",
      name: "陈老师",
      email: "chen@qq.com",
      emailBindingRequired: false,
      message: "邮箱绑定成功"
    } as never);

    await act(async () => {
      setInputValue(codeInput, "654321");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(postSpy).toHaveBeenLastCalledWith("/api/bind-email/confirm", {
      email: "chen@qq.com",
      code: "654321"
    });
    expect(useAuthStore.getState().user).toMatchObject({
      email: "chen@qq.com",
      emailBindingRequired: false
    });
    expect(toast.success).toHaveBeenCalledWith("邮箱绑定成功");
  });

  it("displays '未绑定邮箱' in UserPanel for legacy unbound accounts instead of placeholder @example.com", async () => {
    await act(async () => {
      root.render(<UserPanel open={true} onClose={vi.fn()} />);
    });
    expect(container.textContent).toContain("未绑定邮箱");
    expect(container.textContent).not.toContain("legacy_chen@example.com");
  });

  it("flips emailBindingRequired=true when a business request receives 403 EMAIL_BINDING_REQUIRED", async () => {
    useAuthStore.setState({
      user: {
        id: "teacher-legacy",
        name: "陈老师",
        email: "legacy_chen@example.com",
        emailBindingRequired: false
      },
      isLoading: false
    });

    const adapter = vi.fn().mockRejectedValueOnce(
      new AxiosError("Forbidden", "ERR_BAD_REQUEST", { url: "/api/classes", headers: new AxiosHeaders() }, undefined, {
        status: 403,
        statusText: "Forbidden",
        headers: {},
        config: { url: "/api/classes", headers: new AxiosHeaders() },
        data: {
          code: "EMAIL_BINDING_REQUIRED",
          message: "请先绑定真实邮箱后再使用系统功能"
        }
      })
    );

    await expect(request.get("/api/classes", { adapter })).rejects.toThrow("请先绑定真实邮箱后再使用系统功能");
    expect(useAuthStore.getState().user?.emailBindingRequired).toBe(true);
    expect(toast.error).not.toHaveBeenCalledWith("没有权限访问");
  });

  it("BFF routes /api/me and /api/bind-email/* enforce auth cookie, forward Bearer token, and set no-store", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("BACKEND_URL", "http://backend.local");

    // 未登录直接 401
    cookiesMock.get.mockReturnValue(undefined);
    expect((await meRoute(new Request("http://localhost:3001/api/me"))).status).toBe(401);
    expect(
      (
        await bindSendCodeRoute(
          new Request("http://localhost:3001/api/bind-email/send-code", {
            method: "POST",
            body: JSON.stringify({ email: "chen@qq.com" })
          })
        )
      ).status
    ).toBe(401);
    expect(
      (
        await bindConfirmRoute(
          new Request("http://localhost:3001/api/bind-email/confirm", {
            method: "POST",
            body: JSON.stringify({ email: "chen@qq.com", code: "123456" })
          })
        )
      ).status
    ).toBe(401);

    // 携带 Cookie 透传 /api/me 与 /api/bind-email/*
    cookiesMock.get.mockReturnValue({ name: AUTH_COOKIE_NAME, value: "tok-legacy" });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "t-1", emailBindingRequired: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const meRes = await meRoute(new Request("http://localhost:3001/api/me"));
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get("cache-control")).toBe("no-store");
    expect(await meRes.json()).toMatchObject({ id: "t-1", emailBindingRequired: true });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ sent: true, email: "chen@qq.com" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const sendRes = await bindSendCodeRoute(
      new Request("http://localhost:3001/api/bind-email/send-code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "chen@qq.com" })
      })
    );
    expect(sendRes.status).toBe(200);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "http://backend.local/auth/teacher/bind-email/send-code",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ authorization: "Bearer tok-legacy" })
      })
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "t-1", email: "chen@qq.com", emailBindingRequired: false }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const confirmRes = await bindConfirmRoute(
      new Request("http://localhost:3001/api/bind-email/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "chen@qq.com", code: "123456" })
      })
    );
    expect(confirmRes.status).toBe(200);
    expect(await confirmRes.json()).toMatchObject({ email: "chen@qq.com", emailBindingRequired: false });
  });
});
