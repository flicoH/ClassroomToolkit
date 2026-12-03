import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import toast from "react-hot-toast";
import { AUTH_COOKIE_NAME } from "@/app/api/auth-cookie";
import { POST as sendCodeRoute } from "@/app/api/forgot-password/send-code/route";
import { POST as resetPasswordRoute } from "@/app/api/forgot-password/reset/route";
import { POST as changePasswordRoute } from "@/app/api/change-password/route";
import { LoginForm } from "@/components/Login";
import { UserPanel } from "@/components/UserPanel";
import { useAuthStore } from "@/store/authStore";

const apiMock = vi.hoisted(() => ({
  post: vi.fn()
}));
const cookiesMock = vi.hoisted(() => ({
  get: vi.fn()
}));

vi.mock("@/lib/request", () => ({
  default: { post: apiMock.post }
}));
vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() }
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() })
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: cookiesMock.get }))
}));

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Web required-email registration, forgot-password reset and change-password flows", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    useAuthStore.setState({
      user: { id: "teacher-1", name: "张老师", email: "zhang@example.com" },
      isAuthenticated: true,
      isLoading: false
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("requires a valid email during registration and submits normalized lowercase email", async () => {
    await act(async () => {
      root.render(<LoginForm />);
    });

    const registerSwitch = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "注册")!;
    await act(async () => {
      registerSwitch.click();
    });

    const emailInput = container.querySelector<HTMLInputElement>("#email")!;
    expect(emailInput).not.toBeNull();
    expect(emailInput.required).toBe(true);

    const usernameInput = container.querySelector<HTMLInputElement>("#username")!;
    const passwordInput = container.querySelector<HTMLInputElement>("#password")!;
    const confirmInput = container.querySelector<HTMLInputElement>("#confirmPassword")!;
    const form = container.querySelector("form")!;

    await act(async () => {
      setInputValue(usernameInput, "teacher_new");
      setInputValue(passwordInput, "secret123");
      setInputValue(confirmInput, "secret123");
      setInputValue(emailInput, "   ");
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(apiMock.post).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("注册邮箱不能为空");

    // 拒绝历史占位邮箱域 @example.com
    await act(async () => {
      setInputValue(emailInput, "teacher_new@example.com");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(apiMock.post).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("请输入真实有效的邮箱地址，不能使用示例占位邮箱");

    apiMock.post.mockResolvedValueOnce({
      id: "teacher-new",
      name: "teacher_new",
      email: "teacher@qq.com"
    });

    await act(async () => {
      setInputValue(emailInput, "Teacher@QQ.com");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(apiMock.post).toHaveBeenCalledWith(
      "/api/register",
      expect.objectContaining({
        username: "teacher_new",
        email: "teacher@qq.com"
      })
    );
  });

  it("runs forgot-password 6-digit code verification, resets password to 123456, prompts user to change password, and prefills login", async () => {
    await act(async () => {
      root.render(<LoginForm />);
    });

    const forgotBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("忘记密码"))!;
    await act(async () => {
      forgotBtn.click();
    });

    expect(container.textContent).toContain("找回密码");
    const emailInput = container.querySelector<HTMLInputElement>("#forgot-email")!;
    const codeInput = container.querySelector<HTMLInputElement>("#reset-code")!;
    const sendBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("发送验证码"))!;

    apiMock.post.mockResolvedValueOnce({
      sent: true,
      cooldownSeconds: 60,
      message: "验证码已发送至 alice@example.com，请在 10 分钟内完成验证"
    });

    await act(async () => {
      setInputValue(emailInput, "Alice@Example.com");
    });
    await act(async () => {
      sendBtn.click();
    });

    expect(apiMock.post).toHaveBeenCalledWith("/api/forgot-password/send-code", {
      email: "alice@example.com",
      username: undefined
    });
    expect(container.textContent).toContain("验证码已发送至 alice@example.com");

    apiMock.post.mockResolvedValueOnce({
      reset: true,
      username: "alice",
      message: "密码已重置为 123456，请立即登录并自行修改密码"
    });

    await act(async () => {
      setInputValue(codeInput, "482910");
    });
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(apiMock.post).toHaveBeenLastCalledWith("/api/forgot-password/reset", {
      email: "alice@example.com",
      code: "482910",
      username: undefined
    });
    expect(container.textContent).toContain("密码已重置为 123456");
    expect(container.textContent).toContain("开始 → 修改密码");

    // 点击「前往登录」自动回填用户名并切回登录表单
    const toLoginBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "前往登录")!;
    await act(async () => {
      toLoginBtn.click();
    });
    expect(container.querySelector<HTMLInputElement>("#username")?.value).toBe("alice");
  });

  it("allows logged-in teachers to change password inside UserPanel modal and closes on Escape", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(<UserPanel open={true} onClose={onClose} />);
    });

    const changeBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("修改密码"))!;
    await act(async () => {
      changeBtn.click();
    });

    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    const currentInput = container.querySelector<HTMLInputElement>("#current-password")!;
    const newInput = container.querySelector<HTMLInputElement>("#new-password")!;
    const confirmInput = container.querySelector<HTMLInputElement>("#confirm-new-password")!;
    const form = container.querySelector("form")!;

    // 两次密码不一致拦截
    await act(async () => {
      setInputValue(currentInput, "123456");
      setInputValue(newInput, "abcdef");
      setInputValue(confirmInput, "abcdeg");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain("两次输入的新密码不一致");
    expect(apiMock.post).not.toHaveBeenCalled();

    // 正常提交修改密码
    apiMock.post.mockResolvedValueOnce({ changed: true, message: "密码修改成功" });
    await act(async () => {
      setInputValue(confirmInput, "abcdef");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(apiMock.post).toHaveBeenCalledWith("/api/change-password", {
      currentPassword: "123456",
      newPassword: "abcdef"
    });
    expect(toast.success).toHaveBeenCalledWith("密码修改成功");
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // 重新打开后按 Escape 关闭
    await act(async () => {
      changeBtn.click();
    });
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("BFF routes forward forgot-password and change-password requests with no-store and auth checks", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("BACKEND_URL", "http://backend.local");
    vi.stubEnv("LOGIN_PROXY_SECRET", "secret-1");

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ sent: true }), { status: 200, headers: { "content-type": "application/json" } })
    );
    const sendRes = await sendCodeRoute(
      new Request("http://localhost:3000/api/forgot-password/send-code", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": "203.0.113.8" },
        body: JSON.stringify({ email: "alice@example.com" })
      })
    );
    expect(sendRes.status).toBe(200);
    expect(sendRes.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://backend.local/auth/teacher/forgot-password/send-code",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "x-login-client-ip": "203.0.113.8" })
      })
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ reset: true, username: "alice" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const resetRes = await resetPasswordRoute(
      new Request("http://localhost:3000/api/forgot-password/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com", code: "123456" })
      })
    );
    expect(resetRes.status).toBe(200);
    expect(await resetRes.json()).toMatchObject({ reset: true, username: "alice" });

    // change-password 未登录直接 401
    cookiesMock.get.mockReturnValueOnce(undefined);
    const unauthRes = await changePasswordRoute(
      new Request("http://localhost:3000/api/change-password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: "123456", newPassword: "newpassword" })
      })
    );
    expect(unauthRes.status).toBe(401);

    // 携带 Cookie 正常转发
    cookiesMock.get.mockReturnValueOnce({ name: AUTH_COOKIE_NAME, value: "tok-1" });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ changed: true }), { status: 200, headers: { "content-type": "application/json" } })
    );
    const okChange = await changePasswordRoute(
      new Request("http://localhost:3000/api/change-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword: "123456", newPassword: "newpassword" })
      })
    );
    expect(okChange.status).toBe(200);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "http://backend.local/auth/teacher/change-password",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer tok-1" })
      })
    );
  });
});
