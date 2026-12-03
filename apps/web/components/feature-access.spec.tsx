import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AxiosError, AxiosHeaders } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import toast from "react-hot-toast";
import { AppWindow } from "@/components/AppWindow";
import { CountdownTimer } from "@/components/CountdownTimer";
import { FeatureAccessGate } from "@/components/FeatureAccessGate";
import { StageReportSchedulerView } from "@/components/semester-reports-v2/StageReportSchedulerView";
import { exitBlockedSession } from "@/lib/blocked-session";
import { cookieStorage } from "@/lib/cookie";
import { handleExpiredTeacherSession } from "@/lib/expired-teacher-session";
import {
  FEATURE_ACCESS_DENIED_MESSAGE,
  TRIAL_EXPIRED_MESSAGE,
  TRIAL_EXPIRED_REASON,
  type FeatureTrialInfo
} from "@/lib/feature-access";
import {
  approveReportDraftRecovery,
  registerReportDraft,
  saveReportDraftsForReauthentication
} from "@/lib/report-draft-recovery";
import request from "@/lib/request";
import { useAuthStore } from "@/store/authStore";
import { useFeatureAccessStore } from "@/store/featureAccessStore";
import { useWindowStore } from "@/store/windowStore";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() })
}));
vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() }
}));
vi.mock("@/lib/expired-teacher-session", () => ({
  handleExpiredTeacherSession: vi.fn()
}));
vi.mock("@/lib/blocked-session", () => ({
  exitBlockedSession: vi.fn()
}));

const appRenderCounts = vi.hoisted(() => ({
  countdown: 0,
  stickyNoteQuick: 0,
  stickyNoteUnmountWrites: 0,
  semesterReports: 0,
  semesterReportsV2: 0,
  semesterReportStudio: 0,
  subjectReports: 0
}));

vi.mock("@/components/apps/StickyNotes", () => ({
  StickyNotes: () => <div data-testid="sticky-notes-app">便签管理</div>,
  StickyNoteQuick: () => {
    useEffect(() => {
      appRenderCounts.stickyNoteQuick += 1;
      void fetch("/api/sticky-notes", { method: "POST" });
      return () => {
        // 撤权卸载期间组件自身不应自动触发保存写请求
      };
    }, []);
    return <div data-testid="sticky-note-quick-app">快速便签内容</div>;
  }
}));

vi.mock("@/components/apps/SemesterReports", () => ({
  SemesterReports: () => {
    useEffect(() => {
      appRenderCounts.semesterReports += 1;
    }, []);
    return <div data-testid="semester-reports-v1">旧学期报告</div>;
  }
}));

vi.mock("@/components/apps/SemesterReportsV2", () => ({
  SemesterReportsV2: () => {
    useEffect(() => {
      appRenderCounts.semesterReportsV2 += 1;
    }, []);
    return <div data-testid="semester-reports-v2">学期报告V2</div>;
  }
}));

vi.mock("@/components/apps/SemesterReportStudio", () => ({
  SemesterReportStudio: () => {
    useEffect(() => {
      appRenderCounts.semesterReportStudio += 1;
    }, []);
    return <div data-testid="semester-report-studio">学期报告工作台</div>;
  }
}));

vi.mock("@/components/apps/SubjectReportStudio", () => ({
  SubjectReportStudio: () => {
    useEffect(() => {
      appRenderCounts.subjectReports += 1;
    }, []);
    return <div data-testid="subject-reports-app">学科报告</div>;
  }
}));

import Home from "@/app/page";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}

function makeSnapshot(teacherId: string, allowedFeatureKeys: string[], version = 1, trials: FeatureTrialInfo[] = []) {
  return {
    teacherId,
    source: trials.length ? "trial" : "explicit",
    version,
    updatedAt: "2026-12-03T00:00:00.000Z",
    serverNow: new Date().toISOString(),
    allowedFeatureKeys,
    trials
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Web feature access gating, mid-session revocation and session isolation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;
  let visibilityStateValue: DocumentVisibilityState = "visible";

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    appRenderCounts.countdown = 0;
    appRenderCounts.stickyNoteQuick = 0;
    appRenderCounts.stickyNoteUnmountWrites = 0;
    appRenderCounts.semesterReports = 0;
    appRenderCounts.semesterReportsV2 = 0;
    appRenderCounts.semesterReportStudio = 0;
    appRenderCounts.subjectReports = 0;

    visibilityStateValue = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityStateValue
    });

    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );

    useWindowStore.getState().closeAllWindows();
    useFeatureAccessStore.getState().reset();
    useAuthStore.setState({
      user: { id: "teacher-a", name: "张老师", email: "a@example.com" },
      isAuthenticated: true,
      isLoading: false
    });
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useWindowStore.getState().closeAllWindows();
    useFeatureAccessStore.getState().reset();
    useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false });
    localStorage.clear();
    sessionStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("C1: blocks unauthorized sticky notes, hidden report routes, unknown contentKey and resumeReport drafts with zero mounts or writes", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/feature-access") {
        return jsonResponse(makeSnapshot("teacher-a", ["feedback"], 2));
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(<Home />);
    });

    // 1. 点击菜单中的“便签” -> 禁止挂载 StickyNoteQuick，不触发 /api/sticky-notes，不触发 /api/analytics/events
    const stickyButton = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("便签")
    )!;
    expect(stickyButton).toBeTruthy();

    await act(async () => {
      stickyButton.click();
    });

    expect(container.textContent).toContain(FEATURE_ACCESS_DENIED_MESSAGE);
    expect(appRenderCounts.stickyNoteQuick).toBe(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/sticky-notes")).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/analytics/events")).toBe(false);

    // 2. 隐藏入口与未知 contentKey 直接调用 store.openWindow 也必须被拦截
    await act(async () => {
      useWindowStore.getState().closeAllWindows();
      useWindowStore.getState().openWindow("旧学期报告", "semesterReports");
      useWindowStore.getState().openWindow("学期报告V2", "semesterReportsV2");
      useWindowStore.getState().openWindow("学期工作台", "semesterReportStudio");
      useWindowStore.getState().openWindow("学科报告", "subjectReports");
      useWindowStore.getState().openWindow("未知功能", "unknownEntry");
    });

    expect(appRenderCounts.semesterReports).toBe(0);
    expect(appRenderCounts.semesterReportsV2).toBe(0);
    expect(appRenderCounts.semesterReportStudio).toBe(0);
    expect(appRenderCounts.subjectReports).toBe(0);
    expect(container.querySelectorAll('[role="alert"]').length).toBe(5);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/analytics/events")).toBe(false);

    // 3. 验证 ?resumeReport=1 草稿恢复打开被撤权的学科报告时同样经过权限校验，绝不挂载业务组件
    act(() => root.unmount());
    useWindowStore.getState().closeAllWindows();
    const dispose = registerReportDraft("subject", () => ({ teacherId: "teacher-a", form: { composeStep: 2 } }));
    expect(saveReportDraftsForReauthentication("subject", "teacher-a")).toBe(true);
    dispose();
    expect(approveReportDraftRecovery("teacher-a")).toBe(true);
    window.history.replaceState(null, "", "/?resumeReport=1");

    root = createRoot(container);
    await act(async () => {
      root.render(<Home />);
    });

    expect(useWindowStore.getState().windows.some(w => w.contentKey === "subjectReports")).toBe(true);
    expect(appRenderCounts.subjectReports).toBe(0);
    expect(container.textContent).toContain(FEATURE_ACCESS_DENIED_MESSAGE);
  });

  it("C2 & E2: restricted window shell hides min/max, disables drag, closes topmost on Escape and restores opener focus", async () => {
    const audioSpy = vi.fn();
    vi.stubGlobal("AudioContext", audioSpy);

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/feature-access") {
        return jsonResponse(makeSnapshot("teacher-a", [], 1));
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(<Home />);
    });

    const countdownButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(btn =>
      btn.textContent?.includes("计时器")
    )!;
    countdownButton.focus();

    await act(async () => {
      countdownButton.click();
    });

    // 计时器未开通：不挂载、不初始化 AudioContext、受限窗口隐藏最小化/最大化且禁用拖拽
    expect(audioSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("计时器");
    expect(container.textContent).toContain(FEATURE_ACCESS_DENIED_MESSAGE);
    expect(container.querySelector('[title="最小化"]')).toBeNull();
    expect(container.querySelector('[title="最大化"]')).toBeNull();
    expect(container.querySelector('[title="还原"]')).toBeNull();

    const winBeforeDrag = useWindowStore.getState().windows[0]!;
    const header = Array.from(container.querySelectorAll<HTMLElement>("span")).find(
      el => el.textContent === "计时器" && el.className.includes("truncate")
    )!.parentElement!;
    await act(async () => {
      header.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 50, clientY: 50 }));
      window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 250, clientY: 220 }));
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(useWindowStore.getState().windows[0]!.position).toEqual(winBeforeDrag.position);

    // 叠加第二个受限窗口，按 Escape 仅关闭最顶层窗口；再次按 Escape 关闭第一个窗口并还原焦点到触发按钮
    const feedbackButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(btn =>
      btn.textContent?.includes("意见反馈")
    )!;
    await act(async () => {
      feedbackButton.click();
    });
    expect(useWindowStore.getState().windows).toHaveLength(2);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(useWindowStore.getState().windows).toHaveLength(1);
    expect(useWindowStore.getState().windows[0]!.contentKey).toBe("countdown");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(useWindowStore.getState().windows).toHaveLength(0);
    expect(document.activeElement).toBe(countdownButton);
  });

  it("C3: 30s polling revokes all open sticky-note windows and visibility hide/show suspends CountdownTimer before re-checking", async () => {
    vi.useFakeTimers();
    let allowed = ["sticky-notes", "countdown"];
    const resumeDeferred = createDeferred<Response>();
    let interceptResume = false;

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/feature-access") {
        if (interceptResume) {
          interceptResume = false;
          return resumeDeferred.promise;
        }
        return jsonResponse(makeSnapshot("teacher-a", allowed, 3));
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(<Home />);
    });

    // 打开两个快速便签窗口与一个计时器窗口
    const stickyButton = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("便签")
    )!;
    await act(async () => {
      stickyButton.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(5);
      stickyButton.click();
    });
    expect(container.querySelectorAll('[data-testid="sticky-note-quick-app"]')).toHaveLength(2);

    // 模拟管理员收回 sticky-notes 权限，30s 轮询触发后两个便签窗口同时卸载并切换为受限态
    allowed = ["countdown"];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(container.querySelectorAll('[data-testid="sticky-note-quick-app"]')).toHaveLength(0);
    expect(container.textContent).toContain("该功能权限已变更，当前未保存的内容不会自动提交。");

    // 打开计时器并启动倒计时
    await act(async () => {
      useWindowStore.getState().closeAllWindows();
    });
    const countdownButton = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("计时器")
    )!;
    await act(async () => {
      countdownButton.click();
    });
    const startButton = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("开始")
    )!;
    expect(startButton).toBeTruthy();
    await act(async () => {
      startButton.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const timerBeforeHide = container.textContent;

    // 切离标签页：暂停计时并遮断展示
    visibilityStateValue = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(useFeatureAccessStore.getState().tabSuspended).toBe(true);
    expect(container.textContent).toContain("正在校验功能权限…");

    // 隐藏期间推进时间，回到标签页时在服务端返回前仍保持校验遮断且计时器暂停
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    interceptResume = true;
    visibilityStateValue = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(useFeatureAccessStore.getState().tabSuspended).toBe(true);
    expect(container.textContent).toContain("正在校验功能权限…");

    // 服务端返回 countdown 已收回 -> 立即卸载计时器而不恢复旧界面
    await act(async () => {
      resumeDeferred.resolve(jsonResponse(makeSnapshot("teacher-a", [], 4)));
      await Promise.resolve();
    });
    expect(useFeatureAccessStore.getState().tabSuspended).toBe(false);
    expect(container.textContent).toContain(FEATURE_ACCESS_DENIED_MESSAGE);
    expect(container.textContent).toContain("该功能权限已变更，当前未保存的内容不会自动提交。");
    expect(timerBeforeHide).toBeTruthy();

    // 切离再聚焦窗口（blur -> focus）同样先遮断并触发最新权限校验
    await act(async () => {
      useWindowStore.getState().closeAllWindows();
    });
    allowed = ["feedback"];
    await act(async () => {
      useWindowStore.getState().openWindow("意见反馈", "feedback");
      await Promise.resolve();
    });
    const feedbackWinId = useWindowStore.getState().windows[0]!.id;
    expect(useFeatureAccessStore.getState().windowStates[feedbackWinId]?.status).toBe("allowed");

    allowed = [];
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(useFeatureAccessStore.getState().windowStates[feedbackWinId]?.status).toBe("denied");
  });

  it("C3 (taskbar restore): restoring a minimized window re-checks permissions before revealing content", async () => {
    const restoreDeferred = createDeferred<Response>();
    let interceptRestore = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/feature-access") {
        if (interceptRestore) {
          interceptRestore = false;
          return restoreDeferred.promise;
        }
        return jsonResponse(makeSnapshot("teacher-a", ["countdown"], 1));
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(<Home />);
    });

    await act(async () => {
      useWindowStore.getState().openWindow("计时器", "countdown");
    });
    const winId = useWindowStore.getState().windows[0]!.id;
    expect(useFeatureAccessStore.getState().windowStates[winId]?.status).toBe("allowed");

    // 最小化后还原 -> 触发 revalidating，校验完成前处于受限态且展示“正在校验功能权限…”
    await act(async () => {
      useWindowStore.getState().minimizeWindow(winId);
    });
    interceptRestore = true;
    await act(async () => {
      useWindowStore.getState().restoreWindow(winId);
    });
    expect(useFeatureAccessStore.getState().windowStates[winId]?.revalidating).toBe(true);
    expect(container.textContent).toContain("正在校验功能权限…");

    // 服务端返回已撤权 -> 卸载业务组件
    await act(async () => {
      restoreDeferred.resolve(jsonResponse(makeSnapshot("teacher-a", [], 2)));
      await Promise.resolve();
    });
    expect(useFeatureAccessStore.getState().windowStates[winId]?.status).toBe("denied");
    expect(container.textContent).toContain(FEATURE_ACCESS_DENIED_MESSAGE);
  });

  it("C3 (SSE): closes EventSource immediately on feature_access_denied and marks semester-reports denied", async () => {
    const closeSpy = vi.fn();
    let eventSourceRef: {
      onmessage: ((event: { data: string }) => void) | null;
      onerror: (() => void) | null;
      close: () => void;
    } | null = null;

    class MockEventSource {
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      close = closeSpy;
      constructor() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        eventSourceRef = this;
      }
    }
    vi.stubGlobal("EventSource", MockEventSource);

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/feature-access") {
        return jsonResponse(makeSnapshot("teacher-a", ["semester-reports"], 1));
      }
      return jsonResponse({});
    });

    const getSpy = vi.spyOn(request, "get").mockImplementation(async (url: string) => {
      if (url.includes("/ai-permission")) return { hasPermission: true } as never;
      return [] as never;
    });

    try {
      await act(async () => {
        useWindowStore.getState().openWindow("学期报告", "semesterReportsV2");
        await Promise.resolve();
      });
      const winId = useWindowStore.getState().windows[0]!.id;

      await act(async () => {
        root.render(
          <StageReportSchedulerView
            students={[]}
            subjects={[]}
            onReportsChanged={() => undefined}
            onNavigateToDashboard={() => undefined}
          />
        );
      });

      expect(eventSourceRef).not.toBeNull();
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/feature-access") {
          return jsonResponse(makeSnapshot("teacher-a", [], 2));
        }
        return jsonResponse({});
      });

      await act(async () => {
        eventSourceRef!.onmessage?.({
          data: JSON.stringify({
            type: "feature_access_denied",
            code: "FEATURE_ACCESS_DENIED",
            featureKey: "semester-reports"
          })
        });
      });

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(useFeatureAccessStore.getState().windowStates[winId]?.status).toBe("denied");
    } finally {
      getSpy.mockRestore();
    }
  });

  it("C4 & E3: fails closed on 404/500/malformed payload and recovers cleanly after closing and reopening", async () => {
    // 1. 旧后端 404 / 格式不符的响应必须失败关闭，绝不放行
    fetchMock.mockImplementation(async () => jsonResponse({ statusCode: 404, message: "Not Found" }, 404));

    await act(async () => {
      root.render(<Home />);
    });
    const countdownButton = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("计时器")
    )!;
    await act(async () => {
      countdownButton.click();
    });
    expect(container.textContent).toContain("权限校验失败，请稍后重新打开");

    // 2. 格式畸形的 200 JSON 同样失败关闭
    const closeBtn = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("关闭功能")
    )!;
    await act(async () => {
      closeBtn.click();
    });
    fetchMock.mockImplementation(async () =>
      jsonResponse({ teacherId: "teacher-a", allowedFeatureKeys: "not-an-array" }, 200)
    );
    await act(async () => {
      countdownButton.click();
    });
    expect(container.textContent).toContain("权限校验失败，请稍后重新打开");

    // 3. 关闭后重新打开，服务端恢复正常并已开通 -> 正常进入业务界面并上报 analytics
    const closeBtn2 = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("关闭功能")
    )!;
    await act(async () => {
      closeBtn2.click();
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/feature-access") {
        return jsonResponse(makeSnapshot("teacher-a", ["countdown"], 5));
      }
      return jsonResponse({ ok: true });
    });
    await act(async () => {
      countdownButton.click();
    });
    expect(container.textContent).not.toContain("权限校验失败");
    expect(container.textContent).not.toContain(FEATURE_ACCESS_DENIED_MESSAGE);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/analytics/events")).toBe(true);
  });

  it("C5: request.ts isolates FEATURE_ACCESS_DENIED and AI_REPORT_PERMISSION_DENIED from 401 and IP_LOGIN_BLOCKED", async () => {
    const clearAllSpy = vi.spyOn(cookieStorage, "clearAll").mockImplementation(() => undefined);
    try {
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/feature-access") {
          return jsonResponse(makeSnapshot("teacher-a", ["countdown", "semester-reports"], 1));
        }
        return jsonResponse({});
      });

      await act(async () => {
        useWindowStore.getState().openWindow("计时器", "countdown");
        useWindowStore.getState().openWindow("学期报告", "semesterReportsV2");
        await Promise.resolve();
      });
      const [countdownWin, reportWin] = useWindowStore.getState().windows;

      // 1. 403 FEATURE_ACCESS_DENIED: 不清 Cookie、不登出、不弹通用“没有权限访问”提示，只撤权对应功能
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/feature-access") {
          return jsonResponse(makeSnapshot("teacher-a", ["countdown"], 2));
        }
        return jsonResponse({});
      });
      await expect(
        request.get("/api/semester-reports/reports", {
          adapter: async config => {
            throw new AxiosError("Forbidden", "ERR_BAD_REQUEST", config, undefined, {
              status: 403,
              statusText: "Forbidden",
              headers: new AxiosHeaders(),
              config,
              data: {
                statusCode: 403,
                code: "FEATURE_ACCESS_DENIED",
                message: FEATURE_ACCESS_DENIED_MESSAGE,
                featureKey: "semester-reports"
              }
            });
          }
        })
      ).rejects.toMatchObject({ response: { status: 403 } });

      expect(clearAllSpy).not.toHaveBeenCalled();
      expect(handleExpiredTeacherSession).not.toHaveBeenCalled();
      expect(exitBlockedSession).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(useFeatureAccessStore.getState().windowStates[reportWin!.id]?.status).toBe("denied");
      expect(useFeatureAccessStore.getState().windowStates[countdownWin!.id]?.status).toBe("allowed");

      // 2. 403 AI_REPORT_PERMISSION_DENIED: 不清 Cookie、不弹通用提示、不把整个学期报告标为撤权
      useFeatureAccessStore.setState({
        snapshotStatus: "ready",
        allowedFeatureKeys: ["countdown", "semester-reports"],
        windowStates: {
          [countdownWin!.id]: { status: "allowed", wasAuthorized: true, revalidating: false },
          [reportWin!.id]: { status: "allowed", wasAuthorized: true, revalidating: false }
        }
      });
      await expect(
        request.post(
          "/api/semester-reports/scheduled-tasks",
          {},
          {
            adapter: async config => {
              throw new AxiosError("Forbidden", "ERR_BAD_REQUEST", config, undefined, {
                status: 403,
                statusText: "Forbidden",
                headers: new AxiosHeaders(),
                config,
                data: { code: "AI_REPORT_PERMISSION_DENIED", message: "暂无 AI 汇总报告使用权限" }
              });
            }
          }
        )
      ).rejects.toMatchObject({ response: { status: 403 } });
      expect(clearAllSpy).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(useFeatureAccessStore.getState().windowStates[reportWin!.id]?.status).toBe("allowed");

      // 3. 403 IP_LOGIN_BLOCKED: 清空内存快照、清 Cookie 并调用 exitBlockedSession
      await expect(
        request.get("/api/countdown-timers", {
          adapter: async config => {
            throw new AxiosError("Forbidden", "ERR_BAD_REQUEST", config, undefined, {
              status: 403,
              statusText: "Forbidden",
              headers: new AxiosHeaders(),
              config,
              data: { code: "IP_LOGIN_BLOCKED", message: "当前 IP 已限制登录" }
            });
          }
        })
      ).rejects.toThrow("当前 IP 已限制登录");
      expect(clearAllSpy).toHaveBeenCalledTimes(1);
      expect(exitBlockedSession).toHaveBeenCalledTimes(1);
      expect(useFeatureAccessStore.getState().snapshotStatus).toBe("idle");

      // 4. 401: 清空内存快照并调用 handleExpiredTeacherSession
      await expect(
        request.get("/api/feedback", {
          adapter: async config => {
            throw new AxiosError("Unauthorized", "ERR_BAD_REQUEST", config, undefined, {
              status: 401,
              statusText: "Unauthorized",
              headers: new AxiosHeaders(),
              config,
              data: { message: "登录已过期" }
            });
          }
        })
      ).rejects.toMatchObject({ response: { status: 401 } });
      expect(handleExpiredTeacherSession).toHaveBeenCalledTimes(1);
      expect(useFeatureAccessStore.getState().snapshotStatus).toBe("idle");
    } finally {
      clearAllSpy.mockRestore();
    }
  });

  it("C6: switching accounts resets snapshot, closes windows, drops stale allow/403 responses and writes zero browser storage", async () => {
    const teacherADeferred = createDeferred<Response>();
    let callCount = 0;

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/feature-access") {
        callCount += 1;
        if (callCount === 1) {
          return teacherADeferred.promise;
        }
        return jsonResponse(makeSnapshot("teacher-b", ["countdown"], 1));
      }
      return jsonResponse({});
    });

    // 账号 A 打开窗口触发首次 /api/feature-access（暂未返回）
    await act(async () => {
      useWindowStore.getState().openWindow("计时器", "countdown");
    });
    expect(useWindowStore.getState().windows).toHaveLength(1);

    // 账号 A 发起一个业务请求，但响应会在切换到账号 B 之后才返回 403
    const stale403Deferred = createDeferred<void>();
    const staleRequestPromise = request
      .get("/api/countdown-timers", {
        adapter: async config => {
          await stale403Deferred.promise;
          throw new AxiosError("Forbidden", "ERR_BAD_REQUEST", config, undefined, {
            status: 403,
            statusText: "Forbidden",
            headers: new AxiosHeaders(),
            config,
            data: {
              statusCode: 403,
              code: "FEATURE_ACCESS_DENIED",
              message: FEATURE_ACCESS_DENIED_MESSAGE,
              featureKey: "countdown"
            }
          });
        }
      })
      .catch(() => undefined);

    // 切换到账号 B：应立即清空快照并关闭账号 A 窗口
    await act(async () => {
      useAuthStore.getState().setUser({ id: "teacher-b", name: "李老师", email: "b@example.com" });
    });
    expect(useWindowStore.getState().windows).toHaveLength(0);
    expect(useFeatureAccessStore.getState().snapshotStatus).toBe("idle");

    // 账号 B 打开计时器并获准进入
    await act(async () => {
      useWindowStore.getState().openWindow("计时器", "countdown");
      await Promise.resolve();
    });
    const teacherBWinId = useWindowStore.getState().windows[0]!.id;
    expect(useFeatureAccessStore.getState().teacherId).toBe("teacher-b");
    expect(useFeatureAccessStore.getState().windowStates[teacherBWinId]?.status).toBe("allowed");

    // 晚到的账号 A 的“全禁止”快照与晚到的账号 A 的 403 均被丢弃，不影响账号 B
    await act(async () => {
      teacherADeferred.resolve(jsonResponse(makeSnapshot("teacher-a", [], 9)));
      stale403Deferred.resolve();
      await staleRequestPromise;
    });

    expect(useFeatureAccessStore.getState().teacherId).toBe("teacher-b");
    expect(useFeatureAccessStore.getState().allowedFeatureKeys).toEqual(["countdown"]);
    expect(useFeatureAccessStore.getState().windowStates[teacherBWinId]?.status).toBe("allowed");

    // 权限快照只存内存，不写入 localStorage 或 sessionStorage
    const allStorageEntries = [...Object.entries(localStorage), ...Object.entries(sessionStorage)];
    expect(allStorageEntries.some(([k, v]) => /feature[-_]?access|allowedFeatureKeys/i.test(`${k}:${v}`))).toBe(false);
  });

  it("AppWindow + FeatureAccessGate direct rendering honors restricted mode", async () => {
    fetchMock.mockResolvedValue(jsonResponse(makeSnapshot("teacher-a", ["countdown"], 1)));
    await act(async () => {
      useWindowStore.getState().openWindow("计时器", "countdown");
    });
    const win = useWindowStore.getState().windows[0]!;
    await act(async () => {
      root.render(
        <AppWindow window={win} restricted={false}>
          <FeatureAccessGate window={win}>
            <CountdownTimer />
          </FeatureAccessGate>
        </AppWindow>
      );
    });
    expect(container.querySelector('[title="最小化"]')).not.toBeNull();
    expect(container.querySelector('[title="还原"], [title="最大化"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <AppWindow window={win} restricted={true}>
          <FeatureAccessGate window={win}>
            <CountdownTimer />
          </FeatureAccessGate>
        </AppWindow>
      );
    });
    expect(container.querySelector('[title="最小化"]')).toBeNull();
    expect(container.querySelector('[title="还原"], [title="最大化"]')).toBeNull();
  });

  it("14-day trial: shows desktop badges and in-window countdown, then auto-disables on expiry with trial-ended notice", async () => {
    vi.useFakeTimers();
    const baseNow = new Date("2026-12-17T07:59:50.000Z");
    vi.setSystemTime(baseNow);
    const expiresAt = "2026-12-17T08:00:00.000Z";
    let expired = false;

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/feature-access") {
        if (!expired) {
          return jsonResponse(
            makeSnapshot("teacher-a", ["countdown", "semester-reports", "subject-reports"], 1, [
              {
                featureKey: "semester-reports",
                expiresAt,
                status: "active",
                remainingMs: 10_000
              },
              {
                featureKey: "subject-reports",
                expiresAt,
                status: "active",
                remainingMs: 10_000
              }
            ])
          );
        }
        return jsonResponse(
          makeSnapshot("teacher-a", ["countdown"], 1, [
            {
              featureKey: "semester-reports",
              expiresAt,
              status: "expired",
              remainingMs: 0
            },
            {
              featureKey: "subject-reports",
              expiresAt,
              status: "expired",
              remainingMs: 0
            }
          ])
        );
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(<Home />);
    });

    // 桌面图标展示试用角标
    expect(container.textContent).toContain("试用 <1天");

    // 打开学期报告窗口：展示顶部试用倒计时横幅并挂载报告组件
    const semesterButton = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("学期报告")
    )!;
    await act(async () => {
      semesterButton.click();
    });
    expect(container.textContent).toContain("14 天试用中");
    expect(container.querySelector('[data-testid="semester-report-studio"]')).not.toBeNull();

    // 推进时间跨过 10 秒到期边界：前端自动复核并卸载业务组件，显示试用结束提示
    expired = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
    });
    expect(container.querySelector('[data-testid="semester-report-studio"]')).toBeNull();
    expect(container.textContent).toContain(TRIAL_EXPIRED_MESSAGE);
    expect(container.textContent).toContain("该功能 14 天试用已到期，当前未保存的内容不会自动提交。");
    expect(container.textContent).toContain("试用已到期");

    // 尝试新开已到期的学科报告：0 次挂载，直接显示试用结束提示
    const subjectButton = Array.from(container.querySelectorAll("button")).find(btn =>
      btn.textContent?.includes("学科报告")
    )!;
    await act(async () => {
      subjectButton.click();
    });
    expect(appRenderCounts.subjectReports).toBe(0);
    expect(container.textContent).toContain(TRIAL_EXPIRED_MESSAGE);
  });

  it("14-day trial (API 403 TRIAL_EXPIRED): switches open window to trial-expired state without clearing cookie", async () => {
    const clearAllSpy = vi.spyOn(cookieStorage, "clearAll").mockImplementation(() => undefined);
    const expiredAt = "2026-12-17T08:00:00.000Z";
    try {
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/feature-access") {
          return jsonResponse(
            makeSnapshot("teacher-a", ["countdown", "subject-reports"], 1, [
              { featureKey: "subject-reports", expiresAt: expiredAt, status: "active", remainingMs: 60_000 }
            ])
          );
        }
        return jsonResponse({});
      });

      await act(async () => {
        root.render(<Home />);
      });
      await act(async () => {
        useWindowStore.getState().openWindow("学科报告", "subjectReports");
      });
      expect(container.querySelector('[data-testid="subject-reports-app"]')).not.toBeNull();

      // 服务端返回 403 TRIAL_EXPIRED
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/feature-access") {
          return jsonResponse(
            makeSnapshot("teacher-a", ["countdown"], 1, [
              { featureKey: "subject-reports", expiresAt: expiredAt, status: "expired", remainingMs: 0 }
            ])
          );
        }
        return jsonResponse({});
      });

      await act(async () => {
        await expect(
          request.get("/api/subject-reports/reports", {
            adapter: async config => {
              throw new AxiosError("Forbidden", "ERR_BAD_REQUEST", config, undefined, {
                status: 403,
                statusText: "Forbidden",
                headers: new AxiosHeaders(),
                config,
                data: {
                  statusCode: 403,
                  code: "FEATURE_ACCESS_DENIED",
                  reason: TRIAL_EXPIRED_REASON,
                  expiredAt,
                  message: TRIAL_EXPIRED_MESSAGE,
                  featureKey: "subject-reports"
                }
              });
            }
          })
        ).rejects.toMatchObject({ response: { status: 403 } });
      });

      expect(clearAllSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="subject-reports-app"]')).toBeNull();
      expect(container.textContent).toContain(TRIAL_EXPIRED_MESSAGE);
    } finally {
      clearAllSpy.mockRestore();
    }
  });
});
