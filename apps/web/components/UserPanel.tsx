/*
 * **********************************************************************************************
 *  CopyRight (C) 2026 huangqinjia(flicoH)。
 *  Rights Reserved.
 *  其他任何个人、公司不得使用、复制、传播、修改或商业使用。
 * **********************************************************************************************
 */
"use client";

import { useRef, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import request from "@/lib/request";
import { useAuthStore } from "@/store/authStore";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { KeyRound, Loader2, Lock, LogOut, SwitchCamera, X } from "lucide-react";

interface UserPanelProps {
  open: boolean;
  onClose: () => void;
}

export function UserPanel({ open, onClose }: UserPanelProps) {
  const router = useRouter();
  const { user, logout } = useAuthStore();
  const panelRef = useRef<HTMLDivElement>(null);

  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    // 面板打开后点击外部自动关闭，行为类似系统开始菜单。
    function handleClickOutside(e: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose();
      }
    }
    if (open) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open, onClose]);

  useEffect(() => {
    // 支持键盘 Esc 快速关闭用户面板或修改密码弹窗。
    function handleEsc(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (changePasswordOpen) {
        if (!savingPassword) {
          setChangePasswordOpen(false);
          setCurrentPassword("");
          setNewPassword("");
          setConfirmNewPassword("");
          setPasswordError("");
        }
        return;
      }
      if (open) onClose();
    }
    if (open || changePasswordOpen) {
      document.addEventListener("keydown", handleEsc);
    }
    return () => document.removeEventListener("keydown", handleEsc);
  }, [open, changePasswordOpen, savingPassword, onClose]);

  const openChangePasswordModal = () => {
    onClose();
    setCurrentPassword("");
    setNewPassword("");
    setConfirmNewPassword("");
    setPasswordError("");
    setChangePasswordOpen(true);
  };

  const closeChangePasswordModal = () => {
    if (savingPassword) return;
    setChangePasswordOpen(false);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmNewPassword("");
    setPasswordError("");
  };

  const handleChangePassword = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setPasswordError("");
    if (newPassword.length < 6) {
      setPasswordError("新密码至少需要 6 位");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordError("两次输入的新密码不一致");
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError("新密码不能与当前密码相同");
      return;
    }
    setSavingPassword(true);
    try {
      await request.post("/api/change-password", {
        currentPassword,
        newPassword
      });
      setChangePasswordOpen(false);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setPasswordError("");
      toast.success("密码修改成功");
    } catch (error: unknown) {
      setPasswordError((error as Error).message || "密码修改失败，请重试");
    } finally {
      setSavingPassword(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    onClose();
    router.push("/login");
  };

  const handleSwitchAccount = async () => {
    await logout();
    onClose();
    router.push("/login");
  };

  const handleLock = () => {
    // 当前没有单独锁屏页，先复用登录页作为锁定后的入口。
    onClose();
    router.push("/login");
  };

  return (
    <>
      <div
        ref={panelRef}
        className={`absolute bottom-12 left-4 z-50 w-64 rounded-xl border bg-white/90 dark:bg-slate-900/90 backdrop-blur-md shadow-xl transition-all duration-200 origin-bottom-left ${
          open ? "opacity-100 scale-100 pointer-events-auto" : "opacity-0 scale-95 pointer-events-none"
        }`}
      >
        {/* User Info */}
        <div className="flex items-center gap-3 p-4 border-b">
          <Avatar className="h-12 w-12">
            <AvatarImage src={user?.avatar} />
            <AvatarFallback className="text-lg">{user?.name?.[0] || "?"}</AvatarFallback>
          </Avatar>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold truncate">{user?.name || "未登录"}</p>
            <p className="text-xs text-muted-foreground truncate">
              {user?.emailBindingRequired ? "未绑定邮箱" : user?.email || ""}
            </p>
          </div>
        </div>

        {/* Actions */}
        <div className="p-2">
          <button
            type="button"
            onClick={openChangePasswordModal}
            className="flex items-center gap-3 w-full px-3 py-2.5 rounded-lg text-sm hover:bg-accent transition-colors"
          >
            <KeyRound className="h-4 w-4 text-muted-foreground" />
            <span>修改密码</span>
          </button>
          <button
            type="button"
            onClick={handleLock}
            className="flex items-center gap-3 w-full px-3 py-2.5 rounded-lg text-sm hover:bg-accent transition-colors"
          >
            <Lock className="h-4 w-4 text-muted-foreground" />
            <span>锁定</span>
          </button>
          <button
            type="button"
            onClick={handleSwitchAccount}
            className="flex items-center gap-3 w-full px-3 py-2.5 rounded-lg text-sm hover:bg-accent transition-colors"
          >
            <SwitchCamera className="h-4 w-4 text-muted-foreground" />
            <span>切换账号</span>
          </button>
          <button
            type="button"
            onClick={handleLogout}
            className="flex items-center gap-3 w-full px-3 py-2.5 rounded-lg text-sm hover:bg-accent text-destructive transition-colors"
          >
            <LogOut className="h-4 w-4" />
            <span>退出账号</span>
          </button>
        </div>
      </div>

      {changePasswordOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="change-password-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={e => {
            if (e.target === e.currentTarget) closeChangePasswordModal();
          }}
        >
          <div className="w-full max-w-sm rounded-2xl border bg-white p-5 shadow-2xl dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-4 flex items-center justify-between gap-2">
              <h2 id="change-password-modal-title" className="text-base font-semibold">
                修改登录密码
              </h2>
              <button
                type="button"
                aria-label="关闭修改密码弹窗"
                disabled={savingPassword}
                onClick={closeChangePasswordModal}
                className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleChangePassword} className="space-y-3.5">
              <div className="space-y-1.5">
                <Label htmlFor="current-password">当前密码</Label>
                <Input
                  id="current-password"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={e => setCurrentPassword(e.target.value)}
                  placeholder="请输入当前密码（重置后为 123456）"
                  required
                  disabled={savingPassword}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-password">新密码</Label>
                <Input
                  id="new-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={e => setNewPassword(e.target.value)}
                  placeholder="至少 6 位"
                  required
                  minLength={6}
                  disabled={savingPassword}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="confirm-new-password">确认新密码</Label>
                <Input
                  id="confirm-new-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmNewPassword}
                  onChange={e => setConfirmNewPassword(e.target.value)}
                  placeholder="请再次输入新密码"
                  required
                  minLength={6}
                  disabled={savingPassword}
                />
              </div>
              {passwordError && (
                <p role="alert" className="text-xs text-destructive">
                  {passwordError}
                </p>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" disabled={savingPassword} onClick={closeChangePasswordModal}>
                  取消
                </Button>
                <Button type="submit" disabled={savingPassword}>
                  {savingPassword && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {savingPassword ? "保存中..." : "确认修改"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
