/*
 * **********************************************************************************************
 *  CopyRight (C) 2026 huangqinjia(flicoH)。
 *  Rights Reserved.
 *  其他任何个人、公司不得使用、复制、传播、修改此代码。
 * **********************************************************************************************
 * @Date: 2026-04-18 21:28:36
 * @LastEditors: flicoH
 * @LastEditTime: 2026-12-03 18:39:01
 */
"use client";

import { useEffect, useMemo, useState } from "react";
import { useWindowStore } from "@/store/windowStore";
import { useAuthStore } from "@/store/authStore";
import { useFeatureAccessStore } from "@/store/featureAccessStore";
import {
  formatRemainingTrialDuration,
  formatShortTrialBadge,
  formatTrialDateTime,
  getLiveTrialRemainingMs,
  resolveFeatureForContentKey
} from "@/lib/feature-access";
import { getReportDraftReturnWindow, pruneExpiredReportDrafts } from "@/lib/report-draft-recovery";
import request from "@/lib/request";
import type { User } from "@/types";
import { BindEmailModal } from "@/components/BindEmailModal";
import { UserPanel } from "@/components/UserPanel";
import { MenuBox } from "@/components/MenuBox";
import { AppWindow } from "@/components/AppWindow";
import { FeatureAccessGate } from "@/components/FeatureAccessGate";
import { Taskbar } from "@/components/Taskbar";
import { CountdownTimer } from "@/components/CountdownTimer";
import { GraduationCap, MessageSquareHeart } from "lucide-react";
import { type MenuItemData } from "@/components/MenuItem";
import { GachaMachine } from "@/components/apps/GachaMachine";
import { RandomPicker } from "@/components/apps/RandomPicker";
import { PetPoints } from "@/components/apps/PetPoints";
import { SeatingChart } from "@/components/apps/SeatingChart";
import { StickyNoteQuick, StickyNotes } from "@/components/apps/StickyNotes";
import { StudentManagement } from "@/components/apps/StudentManagement";
import { TaskStats } from "@/components/apps/TaskStats";
import { Feedback } from "@/components/apps/Feedback";
import { SemesterReportsV2 } from "@/components/apps/SemesterReportsV2";
import { SemesterReports } from "@/components/apps/SemesterReports";
import { SemesterReportStudio } from "@/components/apps/SemesterReportStudio";
import { SubjectReportStudio } from "@/components/apps/SubjectReportStudio";
import {
  CartoonCountdownIcon,
  CartoonGachaIcon,
  CartoonPetPointsIcon,
  CartoonRandomPickerIcon,
  CartoonSeatingIcon,
  CartoonSemesterReportIcon,
  CartoonStickyNoteIcon,
  CartoonStudentsIcon,
  CartoonTaskStatsIcon
} from "@/components/icons/CartoonAppIcons";

const menuItems: MenuItemData[] = [
  { name: "计时器", icon: CartoonCountdownIcon, contentKey: "countdown" },
  { name: "随机点名", icon: CartoonRandomPickerIcon, contentKey: "randomPicker" },
  { name: "学生管理", icon: CartoonStudentsIcon, contentKey: "studentManagement" },
  { name: "任务统计", icon: CartoonTaskStatsIcon, contentKey: "taskStats" },
  { name: "座位表", icon: CartoonSeatingIcon, contentKey: "seatingChart" },
  { name: "宠物积分", icon: CartoonPetPointsIcon, contentKey: "petPoints" },
  // 菜单“学期报告”直接进入新工作台；旧版路由映射仍保留兼容。
  // { name: "学期报告", icon: CartoonSemesterReportIcon, contentKey: "semesterReports" },
  { name: "学期报告", icon: CartoonSemesterReportIcon, contentKey: "semesterReportStudio" },
  { name: "学科报告", icon: CartoonSemesterReportIcon, contentKey: "subjectReports" },
  { name: "扭蛋机", icon: CartoonGachaIcon, contentKey: "gachaMachine" },
  { name: "便签", icon: CartoonStickyNoteIcon, contentKey: "stickyNotes" },
  { name: "意见反馈", icon: MessageSquareHeart, contentKey: "feedback" }
];

/** 桌面窗口内容路由：菜单只保存 contentKey，实际组件在这里集中映射。 */
function WindowContent({ contentKey }: { contentKey: string }) {
  switch (contentKey) {
    case "countdown":
      return <CountdownTimer />;
    case "randomPicker":
      return <RandomPicker />;
    case "taskStats":
      return <TaskStats />;
    case "seatingChart":
      return <SeatingChart />;
    case "petPoints":
      return <PetPoints />;
    case "semesterReportsV2":
      return <SemesterReportsV2 />;
    case "semesterReports":
      return <SemesterReports />;
    case "semesterReportStudio":
      return <SemesterReportStudio />;
    case "subjectReports":
      return <SubjectReportStudio />;
    case "gachaMachine":
      return <GachaMachine />;
    case "stickyNotes":
    case "stickyNotesList":
      return <StickyNotes />;
    case "studentManagement":
      return <StudentManagement />;
    case "feedback":
      return <Feedback />;
    default:
      if (contentKey === "stickyNoteQuick" || contentKey.startsWith("stickyNoteQuick-")) {
        return <StickyNoteQuick />;
      }
      return (
        <div className="flex flex-col items-center justify-center h-full">
          <p className="text-muted-foreground mb-4">该功能暂不可用</p>
        </div>
      );
  }
}

const FEATURE_ACCESS_POLL_INTERVAL_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_000_000;

export default function Home() {
  const { windows, openWindow } = useWindowStore();
  const windowStates = useFeatureAccessStore(state => state.windowStates);
  const trials = useFeatureAccessStore(state => state.trials);
  const snapshotSyncedAt = useFeatureAccessStore(state => state.snapshotSyncedAt);
  const tabSuspended = useFeatureAccessStore(state => state.tabSuspended);
  const user = useAuthStore(state => state.user);
  const teacherId = user?.id;
  const emailBindingRequired = Boolean(user?.emailBindingRequired);
  const authLoading = useAuthStore(state => state.isLoading);
  const [panelOpen, setPanelOpen] = useState(false);

  useEffect(() => {
    pruneExpiredReportDrafts();
  }, []);

  // 挂载后从服务端同步最新教师资料，确保历史已登录旧会话也能及时触发强制邮箱绑定。
  useEffect(() => {
    if (authLoading) return;
    let active = true;
    void request
      .get<unknown, User>("/api/me")
      .then(profile => {
        if (!active || !profile?.id) return;
        useAuthStore.getState().setUser({
          id: profile.id,
          username: profile.username,
          name: profile.name,
          email: profile.email,
          avatar: profile.avatar,
          emailBindingRequired: Boolean(profile.emailBindingRequired)
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [authLoading]);

  // 强制绑定邮箱期间关闭已打开业务窗口与开始菜单，避免绕过弹窗访问业务功能。
  useEffect(() => {
    if (!emailBindingRequired) return;
    useWindowStore.getState().closeAllWindows();
    setPanelOpen(false);
  }, [emailBindingRequired]);

  // 登录后拉取一次权限快照用于展示桌面试用角标；打开任意窗口时仍强制实时校验。
  useEffect(() => {
    if (authLoading || !teacherId || emailBindingRequired) return;
    void useFeatureAccessStore.getState().refreshSnapshot({ expectedTeacherId: teacherId, trigger: "desktop-mount" });
  }, [authLoading, emailBindingRequired, teacherId]);

  // 有试用期业务窗口打开时，在到期整点自动触发服务端复核，确保到期立即自动关闭授权。
  useEffect(() => {
    if (!windows.length) return;
    let soonestMs: number | null = null;
    for (const win of windows) {
      const descriptor = resolveFeatureForContentKey(win.contentKey);
      if (!descriptor) continue;
      const trial = trials[descriptor.featureKey];
      if (!trial || trial.status !== "active") continue;
      const remaining = getLiveTrialRemainingMs(trial, snapshotSyncedAt);
      if (soonestMs === null || remaining < soonestMs) {
        soonestMs = remaining;
      }
    }
    if (soonestMs === null) return;
    const delay = Math.min(Math.max(500, soonestMs + 500), MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      void useFeatureAccessStore.getState().refreshSnapshot({ trigger: "trial-expiry" });
    }, delay);
    return () => clearTimeout(timer);
  }, [snapshotSyncedAt, trials, windows]);

  const decoratedMenuItems = useMemo<MenuItemData[]>(() => {
    return menuItems.map(item => {
      const descriptor = resolveFeatureForContentKey(item.contentKey);
      const trial = descriptor ? trials[descriptor.featureKey] : undefined;
      if (!trial) return item;
      const remainingMs = getLiveTrialRemainingMs(trial, snapshotSyncedAt);
      const expiresAtText = formatTrialDateTime(trial.expiresAt);
      if (trial.status === "expired" || remainingMs <= 0) {
        return {
          ...item,
          badge: {
            label: "试用已到期",
            tone: "expired",
            title: expiresAtText
              ? `14 天试用已于 ${expiresAtText} 到期，请联系系统管理员开通`
              : "14 天试用已到期，请联系系统管理员开通"
          }
        };
      }
      return {
        ...item,
        badge: {
          label: formatShortTrialBadge(remainingMs),
          tone: "trial",
          title: `14 天试用中：剩余 ${formatRemainingTrialDuration(remainingMs)}${expiresAtText ? `（到期时间：${expiresAtText}）` : ""}`
        }
      };
    });
  }, [snapshotSyncedAt, trials]);

  // 有业务窗口打开时：可见每 30 秒刷新权限快照；隐藏期间暂停交互，重新可见或获焦先校验再恢复。
  const hasOpenWindows = windows.length > 0;
  useEffect(() => {
    if (!hasOpenWindows) {
      useFeatureAccessStore.getState().setTabSuspended(false);
      return;
    }

    let blurred = false;
    const pollTimer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void useFeatureAccessStore.getState().refreshSnapshot({ trigger: "poll" });
      }
    }, FEATURE_ACCESS_POLL_INTERVAL_MS);

    const handleVisibilityChange = () => {
      const store = useFeatureAccessStore.getState();
      if (document.visibilityState === "hidden") {
        blurred = true;
        store.setTabSuspended(true);
      } else if (document.visibilityState === "visible") {
        blurred = false;
        store.setTabSuspended(true);
        void store.refreshSnapshot({ trigger: "visibility" });
      }
    };

    const handleBlur = () => {
      blurred = true;
    };

    const handleFocus = () => {
      if (!blurred || document.visibilityState !== "visible") return;
      blurred = false;
      const store = useFeatureAccessStore.getState();
      store.setTabSuspended(true);
      void store.refreshSnapshot({ trigger: "focus" });
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("focus", handleFocus);
    return () => {
      clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("focus", handleFocus);
    };
  }, [hasOpenWindows]);

  useEffect(() => {
    if (authLoading || emailBindingRequired) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("resumeReport") !== "1") return;
    const contentKey = getReportDraftReturnWindow(teacherId);
    const descriptor = contentKey ? resolveFeatureForContentKey(contentKey) : null;
    const item = menuItems.find(entry => entry.contentKey === contentKey);
    url.searchParams.delete("resumeReport");
    window.history.replaceState(window.history.state, "", url);
    if (contentKey && (item || descriptor)) {
      openWindow(item?.name || descriptor?.featureName || contentKey, contentKey);
    }
  }, [authLoading, emailBindingRequired, openWindow, teacherId]);

  /** 统一处理桌面图标点击；便签需要每次新开独立小窗，但必须在权限校验通过后才挂载便签组件。 */
  const handleMenuClick = (contentKey: string) => {
    if (emailBindingRequired) return;
    const item = menuItems.find(m => m.contentKey === contentKey);
    if (contentKey === "stickyNotes") {
      openWindow(item?.name || contentKey, `stickyNoteQuick-${Date.now()}`, {
        allowMultiple: true,
        state: "normal",
        prevState: "normal",
        size: { w: 360, h: 430 }
      });
      return;
    }
    openWindow(item?.name || contentKey, contentKey);
  };

  return (
    <div className="fixed inset-0 flex flex-col overflow-hidden">
      {/* Function Menu Area */}
      <div className="absolute inset-x-0 bottom-12 top-4 overflow-y-auto px-4 pb-4 sm:bottom-auto sm:left-0 sm:right-auto sm:top-10 sm:flex sm:items-end sm:overflow-visible sm:px-6">
        <MenuBox items={decoratedMenuItems} onItemClick={handleMenuClick} />
      </div>

      {/* 所有应用窗口先经由 FeatureAccessGate 校验权限，通过后才挂载业务组件。 */}
      {windows.map(win => {
        const descriptor = resolveFeatureForContentKey(win.contentKey);
        const accessEntry = windowStates[win.id];
        const restricted =
          !descriptor || !accessEntry || accessEntry.status !== "allowed" || accessEntry.revalidating || tabSuspended;
        return (
          <AppWindow key={win.id} window={win} restricted={restricted}>
            <FeatureAccessGate window={win}>
              <WindowContent contentKey={win.contentKey} />
            </FeatureAccessGate>
          </AppWindow>
        );
      })}

      {/* 最小化后的窗口入口。 */}
      <Taskbar />

      {/* Bottom Bar - always visible */}
      <div className="absolute bottom-0 z-40 flex h-10 w-full items-center border-t bg-white px-3 backdrop-blur-md dark:bg-slate-900/80 sm:px-4">
        <button
          onClick={() => setPanelOpen(!panelOpen)}
          disabled={emailBindingRequired}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-accent transition-colors text-sm disabled:opacity-50"
        >
          <GraduationCap className="h-4 w-4" />
          <span>开始</span>
        </button>
      </div>

      {/* User Panel */}
      <UserPanel open={panelOpen && !emailBindingRequired} onClose={() => setPanelOpen(false)} />

      {/* 旧账号未绑定真实邮箱时的强制绑定弹窗 */}
      <BindEmailModal open={emailBindingRequired} />
    </div>
  );
}
