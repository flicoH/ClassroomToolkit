/*
 * **********************************************************************************************
 *  CopyRight (C) 2026 huangqinjia(flicoH)。
 *  Rights Reserved.
 *  其他任何个人、公司不得使用、复制、传播、修改此代码。
 * **********************************************************************************************
 * @Date: 2026-04-18 21:28:36
 * @LastEditors: flicoH
 * @LastEditTime: 2026-12-03 15:53:01
 */
"use client";

import { useEffect, useState } from "react";
import { useWindowStore } from "@/store/windowStore";
import { useAuthStore } from "@/store/authStore";
import { getReportDraftReturnWindow, pruneExpiredReportDrafts } from "@/lib/report-draft-recovery";
import { UserPanel } from "@/components/UserPanel";
import { MenuBox } from "@/components/MenuBox";
import { AppWindow } from "@/components/AppWindow";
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
  // { name: "学期报告", icon: CartoonSemesterReportIcon, contentKey: "semesterReportStudio" },
  // { name: "学科报告", icon: CartoonSemesterReportIcon, contentKey: "subjectReports" },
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
    case "stickyNotesList":
      return <StickyNotes />;
    case "studentManagement":
      return <StudentManagement />;
    case "feedback":
      return <Feedback />;
    default:
      if (contentKey.startsWith("stickyNoteQuick")) {
        return <StickyNoteQuick />;
      }
      return (
        <div className="flex flex-col items-center justify-center h-full">
          <p className="text-muted-foreground mb-4">该功能暂不可用</p>
        </div>
      );
  }
}

export default function Home() {
  const { windows, openWindow } = useWindowStore();
  const teacherId = useAuthStore(state => state.user?.id);
  const authLoading = useAuthStore(state => state.isLoading);
  const [panelOpen, setPanelOpen] = useState(false);

  useEffect(() => {
    pruneExpiredReportDrafts();
  }, []);

  useEffect(() => {
    if (authLoading) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("resumeReport") !== "1") return;
    const contentKey = getReportDraftReturnWindow(teacherId);
    const item = menuItems.find(entry => entry.contentKey === contentKey);
    url.searchParams.delete("resumeReport");
    window.history.replaceState(window.history.state, "", url);
    if (item && contentKey) openWindow(item.name, contentKey);
  }, [authLoading, openWindow, teacherId]);

  /** 统一处理桌面图标点击；便签需要每次新开独立小窗，所以单独处理。 */
  const handleMenuClick = (contentKey: string) => {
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
        <MenuBox items={menuItems} onItemClick={handleMenuClick} />
      </div>

      {/* 所有应用窗口都由 windowStore 驱动，保证层级、最小化、聚焦逻辑统一。 */}
      {windows.map(win => (
        <AppWindow key={win.id} window={win}>
          <WindowContent contentKey={win.contentKey} />
        </AppWindow>
      ))}

      {/* 最小化后的窗口入口。 */}
      <Taskbar />

      {/* Bottom Bar - always visible */}
      <div className="absolute bottom-0 z-40 flex h-10 w-full items-center border-t bg-white px-3 backdrop-blur-md dark:bg-slate-900/80 sm:px-4">
        <button
          onClick={() => setPanelOpen(!panelOpen)}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-accent transition-colors text-sm"
        >
          <GraduationCap className="h-4 w-4" />
          <span>开始</span>
        </button>
      </div>

      {/* User Panel */}
      <UserPanel open={panelOpen} onClose={() => setPanelOpen(false)} />
    </div>
  );
}
