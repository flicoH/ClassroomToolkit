/*
 * **********************************************************************************************
 *  CopyRight (C) 2026 huangqinjia(flicoH)。
 *  Rights Reserved.
 *  其他任何个人、公司不得使用、复制、传播、修改或商业使用。
 * **********************************************************************************************
 * @Date: 2026-04-18 23:55:27
 * @LastEditors: flicoH
 * @LastEditTime: 2026-12-03 19:55:00
 */
"use client";

import { BLOCKED_LOGIN_MESSAGE } from "@/lib/blocked-session";
import { useState, useEffect } from "react";
import { useAuthStore } from "@/store/authStore";
import {
  approveReportDraftRecovery,
  pruneExpiredReportDrafts,
  reportDraftReturnPath
} from "@/lib/report-draft-recovery";
import request from "@/lib/request";
import { EMAIL_PATTERN, validateRealEmail } from "@/lib/email-validation";
import type { User } from "@/types";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardFooter } from "@/components/ui/card";
import { CheckCircle2, GraduationCap, Loader2, Mail } from "lucide-react";

export function getLoginRedirect(redirect: string | null, origin: string) {
  if (!redirect?.startsWith("/") || redirect.startsWith("//")) return "/";
  try {
    const target = new URL(redirect, origin);
    return target.origin === origin ? target.href : "/";
  } catch {
    return "/";
  }
}

export const LoginForm = () => {
  const [mode, setMode] = useState<"login" | "register" | "forgot">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [resetCode, setResetCode] = useState("");
  const [forgotUsername, setForgotUsername] = useState("");
  const [needForgotUsername, setNeedForgotUsername] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [codeSentTip, setCodeSentTip] = useState("");
  const [resetResult, setResetResult] = useState<{ username: string; message: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const { setUser } = useAuthStore();

  useEffect(() => {
    pruneExpiredReportDrafts();
    try {
      if (sessionStorage.getItem("ip-login-blocked")) {
        sessionStorage.removeItem("ip-login-blocked");
        toast.error(BLOCKED_LOGIN_MESSAGE, { id: "ip-login-blocked" });
      }
    } catch {
      // Login remains available with browser storage disabled.
    }
  }, []);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = setInterval(() => {
      setCooldownSeconds(prev => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  const resetForm = () => {
    setUsername("");
    setPassword("");
    setConfirmPassword("");
    setName("");
    setEmail("");
    setResetCode("");
    setForgotUsername("");
    setNeedForgotUsername(false);
    setCodeSentTip("");
    setResetResult(null);
  };

  const switchMode = (nextMode: "login" | "register" | "forgot", prefillUsername?: string) => {
    setMode(nextMode);
    resetForm();
    if (prefillUsername) {
      setUsername(prefillUsername);
    }
  };

  /** 忘记密码：通过后端 SMTP 邮箱发送 6 位数字验证码。 */
  const handleSendResetCode = async () => {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      toast.error("请输入注册邮箱");
      return;
    }
    if (!EMAIL_PATTERN.test(normalizedEmail)) {
      toast.error("请输入有效的邮箱地址");
      return;
    }
    setSendingCode(true);
    setResetResult(null);
    try {
      const res = await request.post<unknown, { sent: boolean; cooldownSeconds?: number; message?: string }>(
        "/api/forgot-password/send-code",
        {
          email: normalizedEmail,
          username: forgotUsername.trim() || undefined
        }
      );
      const tip = res?.message || `验证码已发送至 ${normalizedEmail}，请在 10 分钟内完成验证`;
      setCodeSentTip(tip);
      setCooldownSeconds(res?.cooldownSeconds ?? 60);
      toast.success("验证码已发送，请查收邮件");
    } catch (error: unknown) {
      const msg = (error as Error).message || "发送验证码失败";
      if (msg.includes("多个历史账号")) {
        setNeedForgotUsername(true);
      }
      toast.error(msg);
    } finally {
      setSendingCode(false);
    }
  };

  /** 提交登录、注册或忘记密码重置表单。 */
  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (mode === "forgot") {
      const normalizedEmail = email.trim().toLowerCase();
      if (!normalizedEmail || !EMAIL_PATTERN.test(normalizedEmail)) {
        toast.error("请输入有效的邮箱地址");
        return;
      }
      const trimmedCode = resetCode.trim();
      if (!/^\d{6}$/.test(trimmedCode)) {
        toast.error("请输入 6 位数字验证码");
        return;
      }
      setLoading(true);
      try {
        const res = await request.post<unknown, { reset: boolean; username: string; message: string }>(
          "/api/forgot-password/reset",
          {
            email: normalizedEmail,
            code: trimmedCode,
            username: forgotUsername.trim() || undefined
          }
        );
        setResetResult({
          username: res.username,
          message: res.message || "密码已重置为 123456，请立即登录并自行修改密码"
        });
        setResetCode("");
        toast.success("密码已重置为 123456，请登录后尽快自行修改密码");
      } catch (error: unknown) {
        const msg = (error as Error).message || "重置密码失败";
        if (msg.includes("多个历史账号")) {
          setNeedForgotUsername(true);
        }
        toast.error(msg);
      } finally {
        setLoading(false);
      }
      return;
    }

    if (mode === "register") {
      const normalizedEmail = email.trim().toLowerCase();
      if (!normalizedEmail) {
        toast.error("注册邮箱不能为空");
        return;
      }
      const emailError = validateRealEmail(normalizedEmail);
      if (emailError) {
        toast.error(emailError);
        return;
      }
      if (password !== confirmPassword) {
        toast.error("两次输入的密码不一致");
        return;
      }
      if (password.length < 6) {
        toast.error("密码至少需要 6 位");
        return;
      }
    }

    setLoading(true);
    try {
      const data = await request.post<unknown, User>(
        mode === "login" ? "/api/login" : "/api/register",
        mode === "login"
          ? {
              username,
              password
            }
          : {
              username,
              password,
              name: name.trim() || username.trim(),
              email: email.trim().toLowerCase()
            }
      );
      try {
        setUser(data);
      } catch {
        // The server has already issued its session cookie even if the profile cache is unavailable.
      }
      toast.success(mode === "login" ? "登录成功" : "注册成功");
      const redirect = new URLSearchParams(window.location.search).get("redirect");
      const canResume = approveReportDraftRecovery(mode === "login" ? data.id : undefined);
      const target = getLoginRedirect(
        redirect === reportDraftReturnPath && !canResume ? null : redirect,
        window.location.origin
      );
      window.location.replace(target);
    } catch (error: unknown) {
      const err = error as Error;
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card className="w-95 max-w-sm backdrop-blur-md bg-white/80 dark:bg-slate-900/80 shadow-xl border border-border/50">
      <CardHeader className="space-y-1 text-center">
        <div className="flex justify-center mb-4">
          <div className="p-3 rounded-full bg-primary/10">
            <GraduationCap className="h-10 w-10 text-primary" />
          </div>
        </div>
        <h1 className="text-2xl font-bold leading-tight">
          {mode === "login" ? "课堂小工具" : mode === "register" ? "注册教师账号" : "找回密码"}
        </h1>
        {mode === "forgot" && (
          <p className="text-xs text-muted-foreground">输入注册邮箱获取 6 位验证码，验证通过后密码将重置为 123456</p>
        )}
      </CardHeader>
      <CardContent>
        {mode === "forgot" && resetResult ? (
          <div
            role="status"
            className="space-y-4 rounded-xl border border-emerald-200 bg-emerald-50/80 p-4 text-sm dark:border-emerald-900/60 dark:bg-emerald-950/40"
          >
            <div className="flex items-start gap-2.5">
              <CheckCircle2
                aria-hidden="true"
                className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400"
              />
              <div className="space-y-1.5">
                <p className="font-semibold text-emerald-900 dark:text-emerald-100">密码已重置为 123456</p>
                <p className="text-emerald-800 dark:text-emerald-200">
                  账号 <strong>{resetResult.username}</strong> 的密码已成功重置为 <strong>123456</strong>。
                </p>
                <p className="text-xs text-emerald-700 dark:text-emerald-300">
                  为保障账号安全，请立即使用新密码登录，并在左下角「开始 → 修改密码」中尽快自行修改为您自己的密码。
                </p>
              </div>
            </div>
            <Button type="button" className="w-full" onClick={() => switchMode("login", resetResult.username)}>
              前往登录
            </Button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {mode !== "forgot" && (
              <div className="space-y-2">
                <Label htmlFor="username">用户名</Label>
                <Input
                  id="username"
                  type="text"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  placeholder="请输入用户名"
                  required
                  disabled={loading}
                />
              </div>
            )}

            {mode === "register" && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="name">教师姓名</Label>
                  <Input
                    id="name"
                    type="text"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="请输入教师姓名"
                    disabled={loading}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="email">
                    邮箱 <span className="text-destructive">*</span>
                  </Label>
                  <Input
                    id="email"
                    type="email"
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="请输入邮箱（必填，用于找回密码）"
                    required
                    disabled={loading}
                  />
                </div>
              </>
            )}

            {mode === "forgot" && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="forgot-email">
                    注册邮箱 <span className="text-destructive">*</span>
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      id="forgot-email"
                      type="email"
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      placeholder="请输入注册时填写的邮箱"
                      required
                      disabled={loading || sendingCode}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="shrink-0"
                      disabled={loading || sendingCode || cooldownSeconds > 0}
                      onClick={handleSendResetCode}
                    >
                      {sendingCode ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : cooldownSeconds > 0 ? (
                        `${cooldownSeconds}s`
                      ) : (
                        <>
                          <Mail className="mr-1.5 h-3.5 w-3.5" />
                          发送验证码
                        </>
                      )}
                    </Button>
                  </div>
                  {codeSentTip && (
                    <p role="status" className="text-xs text-emerald-700 dark:text-emerald-300">
                      {codeSentTip}
                    </p>
                  )}
                </div>

                {needForgotUsername && (
                  <div className="space-y-2">
                    <Label htmlFor="forgot-username">用户名</Label>
                    <Input
                      id="forgot-username"
                      type="text"
                      value={forgotUsername}
                      onChange={e => setForgotUsername(e.target.value)}
                      placeholder="该邮箱关联多个账号，请补充用户名"
                      disabled={loading || sendingCode}
                    />
                  </div>
                )}

                <div className="space-y-2">
                  <Label htmlFor="reset-code">
                    6 位验证码 <span className="text-destructive">*</span>
                  </Label>
                  <Input
                    id="reset-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={resetCode}
                    onChange={e => setResetCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    placeholder="请输入邮件中的 6 位数字验证码"
                    required
                    disabled={loading}
                  />
                </div>
              </>
            )}

            {mode !== "forgot" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="password">密码</Label>
                  {mode === "login" && (
                    <button
                      type="button"
                      className="text-xs text-primary underline-offset-2 hover:underline"
                      onClick={() => switchMode("forgot")}
                      disabled={loading}
                    >
                      忘记密码？
                    </button>
                  )}
                </div>
                <Input
                  id="password"
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="请输入密码"
                  required
                  minLength={mode === "register" ? 6 : undefined}
                  disabled={loading}
                />
              </div>
            )}

            {mode === "register" && (
              <div className="space-y-2">
                <Label htmlFor="confirmPassword">确认密码</Label>
                <Input
                  id="confirmPassword"
                  type="password"
                  value={confirmPassword}
                  onChange={e => setConfirmPassword(e.target.value)}
                  placeholder="请再次输入密码"
                  required
                  minLength={6}
                  disabled={loading}
                />
              </div>
            )}

            <Button type="submit" className="w-full" disabled={loading}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {mode === "login"
                ? loading
                  ? "登录中..."
                  : "登录"
                : mode === "register"
                  ? loading
                    ? "注册中..."
                    : "注册并登录"
                  : loading
                    ? "重置中..."
                    : "验证并重置密码为 123456"}
            </Button>
          </form>
        )}
      </CardContent>
      <CardFooter className="justify-center">
        <p className="text-center text-sm text-muted-foreground">
          {mode === "login" ? (
            <>
              没有账号？
              <button
                type="button"
                className="text-primary underline underline-offset-2 hover:no-underline"
                onClick={() => switchMode("register")}
                disabled={loading}
              >
                注册
              </button>
            </>
          ) : (
            <>
              {mode === "register" ? "已有账号？" : "想起密码了？"}
              <button
                type="button"
                className="text-primary underline underline-offset-2 hover:no-underline"
                onClick={() => switchMode("login")}
                disabled={loading}
              >
                返回登录
              </button>
            </>
          )}
        </p>
      </CardFooter>
    </Card>
  );
};
