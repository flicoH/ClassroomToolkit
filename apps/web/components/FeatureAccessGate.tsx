"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Clock, Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  FEATURE_ACCESS_DENIED_MESSAGE,
  TRIAL_EXPIRED_MESSAGE,
  formatRemainingTrialDuration,
  formatTrialDateTime,
  getLiveTrialRemainingMs,
  resolveFeatureForContentKey
} from "@/lib/feature-access";
import { useFeatureAccessStore } from "@/store/featureAccessStore";
import { useWindowStore, type WindowItem } from "@/store/windowStore";

interface FeatureAccessGateProps {
  window: WindowItem;
  children: ReactNode;
}

/**
 * 业务窗口挂载前的功能权限闸门：
 * - checking / denied / error 状态下绝不挂载业务组件，杜绝初始化写请求、定时器、音效和快捷键启动；
 * - 限时试用中的功能在顶部展示剩余时长与到期时间，到期后立即卸载并提示试用结束；
 * - 已授权窗口在标签页隐藏或恢复校验期间暂停展示与交互，撤权后立刻卸载整棵业务子树。
 */
export function FeatureAccessGate({ window: win, children }: FeatureAccessGateProps) {
  const closeWindow = useWindowStore(state => state.closeWindow);
  const entry = useFeatureAccessStore(state => state.windowStates[win.id]);
  const tabSuspended = useFeatureAccessStore(state => state.tabSuspended);
  const trials = useFeatureAccessStore(state => state.trials);
  const snapshotSyncedAt = useFeatureAccessStore(state => state.snapshotSyncedAt);
  const beginWindowCheck = useFeatureAccessStore(state => state.beginWindowCheck);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [tickNow, setTickNow] = useState(() => Date.now());

  const descriptor = resolveFeatureForContentKey(win.contentKey);
  const featureName = descriptor?.featureName || win.title;
  const trial = descriptor ? (trials[descriptor.featureKey] ?? null) : null;
  const status = !descriptor ? "denied" : (entry?.status ?? "checking");
  const isRevalidating = Boolean(status === "allowed" && (entry?.revalidating || tabSuspended));
  const isActiveTrial = Boolean(status === "allowed" && trial && trial.status === "active");
  const isExpiredTrial = Boolean(status === "denied" && trial && trial.status === "expired");

  useEffect(() => {
    if (!entry) {
      void beginWindowCheck(win.id, win.contentKey, false);
    }
  }, [beginWindowCheck, entry, win.contentKey, win.id]);

  useEffect(() => {
    if (!isActiveTrial) return;
    const timer = setInterval(() => {
      setTickNow(Date.now());
    }, 60_000);
    return () => clearInterval(timer);
  }, [isActiveTrial]);

  useEffect(() => {
    if (win.state === "minimized") return;
    if (status === "denied" || status === "error") {
      closeButtonRef.current?.focus();
    }
  }, [status, win.state]);

  const handleClose = () => {
    closeWindow(win.id, { restoreFocus: true });
  };

  if (status === "checking") {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex h-full min-h-[260px] flex-col items-center justify-center gap-4 p-6 text-center"
      >
        <Loader2 aria-hidden="true" className="h-9 w-9 animate-spin text-indigo-600" />
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">{featureName}</h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">正在校验功能权限…</p>
        </div>
        <Button ref={closeButtonRef} type="button" variant="outline" onClick={handleClose}>
          关闭功能
        </Button>
      </div>
    );
  }

  if (status === "denied") {
    const expiredAtText = isExpiredTrial ? formatTrialDateTime(trial?.expiresAt) : "";
    return (
      <div
        role="alert"
        className="flex h-full min-h-[260px] flex-col items-center justify-center gap-4 p-6 text-center"
      >
        <div
          className={[
            "flex h-14 w-14 items-center justify-center rounded-2xl",
            isExpiredTrial
              ? "bg-rose-50 text-rose-600 dark:bg-rose-950/60 dark:text-rose-300"
              : "bg-amber-50 text-amber-600 dark:bg-amber-950/60 dark:text-amber-300"
          ].join(" ")}
        >
          {isExpiredTrial ? (
            <Clock aria-hidden="true" className="h-7 w-7" />
          ) : (
            <Lock aria-hidden="true" className="h-7 w-7" />
          )}
        </div>
        <div className="max-w-md space-y-2">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{featureName}</h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {isExpiredTrial ? TRIAL_EXPIRED_MESSAGE : FEATURE_ACCESS_DENIED_MESSAGE}
          </p>
          {expiredAtText && (
            <p className="text-xs text-slate-500 dark:text-slate-400">试用已于 {expiredAtText} 自动关闭</p>
          )}
          {entry?.wasAuthorized && (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {isExpiredTrial
                ? "该功能 14 天试用已到期，当前未保存的内容不会自动提交。"
                : "该功能权限已变更，当前未保存的内容不会自动提交。"}
            </p>
          )}
        </div>
        <Button ref={closeButtonRef} type="button" variant="outline" onClick={handleClose}>
          关闭功能
        </Button>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div
        role="alert"
        className="flex h-full min-h-[260px] flex-col items-center justify-center gap-4 p-6 text-center"
      >
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 dark:bg-rose-950/60 dark:text-rose-300">
          <AlertTriangle aria-hidden="true" className="h-7 w-7" />
        </div>
        <div className="max-w-md space-y-2">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{featureName}</h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">权限校验失败，请稍后重新打开</p>
          {entry?.wasAuthorized && (
            <p className="text-xs text-rose-700 dark:text-rose-300">
              当前未保存的内容不会自动提交，请稍后关闭并重新打开。
            </p>
          )}
        </div>
        <Button ref={closeButtonRef} type="button" variant="outline" onClick={handleClose}>
          关闭功能
        </Button>
      </div>
    );
  }

  if (isRevalidating) {
    return (
      <div className="relative h-full w-full">
        <div
          role="status"
          aria-live="polite"
          className="flex h-full min-h-[260px] flex-col items-center justify-center gap-4 p-6 text-center"
        >
          <Loader2 aria-hidden="true" className="h-9 w-9 animate-spin text-indigo-600" />
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">{featureName}</h2>
            <p className="text-sm text-slate-600 dark:text-slate-300">正在校验功能权限…</p>
          </div>
          <Button ref={closeButtonRef} type="button" variant="outline" onClick={handleClose}>
            关闭功能
          </Button>
        </div>
        {/* 校验完成前隐藏且不可交互，防止未复核前继续展示或操作上次业务内容。 */}
        <div className="hidden" aria-hidden="true">
          {children}
        </div>
      </div>
    );
  }

  if (isActiveTrial && trial) {
    const liveRemainingMs = getLiveTrialRemainingMs(trial, snapshotSyncedAt, tickNow);
    const expiresAtText = formatTrialDateTime(trial.expiresAt);
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div
          role="status"
          aria-live="polite"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-sky-200 bg-sky-50 px-4 py-2 text-xs text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-100"
        >
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Clock aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-300" />
            <span>
              14 天试用中 · 剩余 {formatRemainingTrialDuration(liveRemainingMs)}
              {expiresAtText ? `（到期时间：${expiresAtText}）` : ""}
            </span>
          </span>
          <span className="text-sky-700 dark:text-sky-300">到期后将自动关闭授权，如需长期使用请联系系统管理员</span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      </div>
    );
  }

  return <>{children}</>;
}
