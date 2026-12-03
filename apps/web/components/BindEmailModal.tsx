"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { Loader2, LogOut, Mail, ShieldCheck } from "lucide-react";
import request from "@/lib/request";
import { validateRealEmail } from "@/lib/email-validation";
import { useAuthStore } from "@/store/authStore";
import type { User } from "@/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface BindEmailModalProps {
  open: boolean;
}

/**
 * 旧教师账号未绑定真实邮箱时的强制阻断弹窗：
 * - 不允许跳过进入桌面，必须获取 6 位邮箱验证码并验证通过后才解锁；
 * - 提供“退出登录”出口，避免切错账号时无法退出。
 */
export function BindEmailModal({ open }: BindEmailModalProps) {
  const router = useRouter();
  const { user, setUser, logout } = useAuthStore();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sendingCode, setSendingCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [errorMessage, setErrorMessage] = useState("");
  const [codeSentTip, setCodeSentTip] = useState("");

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = setInterval(() => {
      setCooldownSeconds(prev => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  if (!open) return null;

  const handleSendCode = async () => {
    setErrorMessage("");
    const normalizedEmail = email.trim().toLowerCase();
    const validationError = validateRealEmail(normalizedEmail);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    setSendingCode(true);
    try {
      const res = await request.post<unknown, { cooldownSeconds?: number; message?: string }>(
        "/api/bind-email/send-code",
        { email: normalizedEmail }
      );
      const nextCooldown = typeof res?.cooldownSeconds === "number" ? res.cooldownSeconds : 60;
      setCooldownSeconds(nextCooldown);
      const tip = res?.message || `验证码已发送至 ${normalizedEmail}，请在 10 分钟内完成验证`;
      setCodeSentTip(tip);
      toast.success("绑定验证码已发送，请查收邮件");
    } catch (error: unknown) {
      setErrorMessage((error as Error).message || "发送验证码失败，请稍后重试");
    } finally {
      setSendingCode(false);
    }
  };

  const handleConfirmBind = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrorMessage("");
    const normalizedEmail = email.trim().toLowerCase();
    const validationError = validateRealEmail(normalizedEmail);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }
    const normalizedCode = code.trim();
    if (!/^\d{6}$/.test(normalizedCode)) {
      setErrorMessage("请输入邮件中收到的 6 位数字验证码");
      return;
    }

    setSubmitting(true);
    try {
      const res = await request.post<unknown, User & { message?: string }>("/api/bind-email/confirm", {
        email: normalizedEmail,
        code: normalizedCode
      });
      const updatedUser: User = {
        id: res.id || user?.id || "",
        username: res.username ?? user?.username,
        name: res.name || user?.name || "",
        email: res.email || normalizedEmail,
        avatar: res.avatar ?? user?.avatar,
        emailBindingRequired: false
      };
      setUser(updatedUser);
      setEmail("");
      setCode("");
      setCodeSentTip("");
      setErrorMessage("");
      toast.success(res.message || "邮箱绑定成功");
    } catch (error: unknown) {
      setErrorMessage((error as Error).message || "邮箱绑定失败，请核对验证码后重试");
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    router.replace("/login");
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="bind-email-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="my-auto w-full max-w-md rounded-2xl border bg-white p-5 shadow-2xl dark:border-slate-800 dark:bg-slate-900 sm:p-6">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h2 id="bind-email-modal-title" className="text-base font-semibold">
                请先绑定您的真实邮箱
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                当前账号：{user?.name || user?.username || "教师账号"}
                {user?.username && user?.name && user.name !== user.username ? `（${user.username}）` : ""}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={submitting || sendingCode}
            onClick={handleLogout}
            className="shrink-0 text-muted-foreground hover:text-destructive"
          >
            <LogOut className="mr-1 h-4 w-4" />
            退出登录
          </Button>
        </div>

        <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          您的账号尚未绑定真实邮箱。为保障账号安全与后续「忘记密码」找回功能正常使用，请获取 6
          位邮箱验证码完成绑定后再进入系统。
        </div>

        <form onSubmit={handleConfirmBind} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="bind-email-input">绑定邮箱</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="bind-email-input"
                type="email"
                autoComplete="email"
                placeholder="请输入您的真实邮箱（如 QQ/163 邮箱）"
                value={email}
                onChange={e => {
                  setEmail(e.target.value);
                  if (errorMessage) setErrorMessage("");
                }}
                required
                disabled={submitting || sendingCode}
                className="flex-1"
              />
              <Button
                type="button"
                variant="outline"
                disabled={sendingCode || submitting || cooldownSeconds > 0}
                onClick={handleSendCode}
                className="shrink-0 sm:w-32"
              >
                {sendingCode ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : cooldownSeconds > 0 ? (
                  `${cooldownSeconds}s 后重发`
                ) : (
                  <>
                    <Mail className="mr-1.5 h-3.5 w-3.5" />
                    获取验证码
                  </>
                )}
              </Button>
            </div>
            {codeSentTip && <p className="text-xs text-emerald-700 dark:text-emerald-400">{codeSentTip}</p>}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="bind-email-code-input">6 位邮箱验证码</Label>
            <Input
              id="bind-email-code-input"
              type="text"
              inputMode="numeric"
              maxLength={6}
              placeholder="请输入邮件中的 6 位数字验证码"
              value={code}
              onChange={e => {
                setCode(e.target.value.replace(/\D/g, "").slice(0, 6));
                if (errorMessage) setErrorMessage("");
              }}
              required
              disabled={submitting}
            />
          </div>

          {errorMessage && (
            <p role="alert" className="text-xs text-destructive">
              {errorMessage}
            </p>
          )}

          <div className="flex flex-col gap-2 pt-1">
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {submitting ? "正在验证绑定..." : "验证并绑定邮箱"}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              绑定完成后自动解锁课堂小工具；如需使用其他账号可点击右上角退出登录。
            </p>
          </div>
        </form>
      </div>
    </div>
  );
}
