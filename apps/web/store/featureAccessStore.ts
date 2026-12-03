import { create } from "zustand";
import { trackFeatureOpen } from "@/lib/analytics";
import { exitBlockedSession } from "@/lib/blocked-session";
import { cookieStorage } from "@/lib/cookie";
import { handleExpiredTeacherSession } from "@/lib/expired-teacher-session";
import {
  TRIAL_EXPIRED_REASON,
  isValidFeatureAccessSnapshot,
  resolveFeatureForContentKey,
  type FeatureKey,
  type FeatureTrialInfo
} from "@/lib/feature-access";
import { useAuthStore } from "@/store/authStore";
import { useWindowStore } from "@/store/windowStore";

export type WindowAccessStatus = "checking" | "allowed" | "denied" | "error";

export interface WindowAccessEntry {
  status: WindowAccessStatus;
  /** 窗口是否曾处于已授权运行状态，用于撤权时提示未保存内容不会自动提交。 */
  wasAuthorized: boolean;
  /** 从最小化还原或标签页恢复期间先校验再展示内容。 */
  revalidating: boolean;
}

interface FeatureAccessStoreState {
  /** 仅保存在内存中，不写入 localStorage/sessionStorage 作为持久授权。 */
  teacherId: string | null;
  snapshotStatus: "idle" | "loading" | "ready" | "error";
  allowedFeatureKeys: string[];
  trials: Record<string, FeatureTrialInfo>;
  snapshotSyncedAt: number | null;
  version: number | null;
  requestSeq: number;
  /** 标签页隐藏或重新可见/获焦校验中，暂停业务计时、音效与交互。 */
  tabSuspended: boolean;
  windowStates: Record<string, WindowAccessEntry>;

  beginWindowCheck: (windowId: string, contentKey: string, isRestore?: boolean) => Promise<void>;
  refreshSnapshot: (options?: { expectedTeacherId?: string | null; trigger?: string }) => Promise<void>;
  handleFeatureDenied: (
    requestTeacherId: string | null | undefined,
    featureKey?: string | null,
    details?: { reason?: string | null; expiredAt?: string | null }
  ) => void;
  setTabSuspended: (suspended: boolean) => void;
  hasFeature: (featureKey: FeatureKey) => boolean;
  clearWindowState: (windowId: string) => void;
  reset: () => void;
}

function getCurrentTeacherId(): string | null {
  return useAuthStore.getState().user?.id ?? null;
}

export const useFeatureAccessStore = create<FeatureAccessStoreState>()((set, get) => ({
  teacherId: null,
  snapshotStatus: "idle",
  allowedFeatureKeys: [],
  trials: {},
  snapshotSyncedAt: null,
  version: null,
  requestSeq: 0,
  tabSuspended: false,
  windowStates: {},

  beginWindowCheck: async (windowId, contentKey, isRestore = false) => {
    const descriptor = resolveFeatureForContentKey(contentKey);
    if (!descriptor) {
      set(state => ({
        windowStates: {
          ...state.windowStates,
          [windowId]: { status: "denied", wasAuthorized: false, revalidating: false }
        }
      }));
      return;
    }

    set(state => {
      const prev = state.windowStates[windowId];
      // 从最小化还原曾已授权的窗口时先遮断交互并等待服务端复核；新开窗口绝不挂载业务组件。
      const keepMountedWhileRevalidating = Boolean(isRestore && prev?.status === "allowed" && prev.wasAuthorized);
      return {
        windowStates: {
          ...state.windowStates,
          [windowId]: keepMountedWhileRevalidating
            ? { status: "allowed", wasAuthorized: true, revalidating: true }
            : { status: "checking", wasAuthorized: prev?.wasAuthorized ?? false, revalidating: false }
        }
      };
    });

    await get().refreshSnapshot({ trigger: isRestore ? "window-restore" : "window-open" });
  },

  refreshSnapshot: async options => {
    const expectedTeacherId = options?.expectedTeacherId ?? getCurrentTeacherId();
    const seq = get().requestSeq + 1;
    set(state => ({
      requestSeq: seq,
      snapshotStatus: state.snapshotStatus === "ready" ? "ready" : "loading",
      teacherId: expectedTeacherId
    }));

    const isStale = () => {
      if (get().requestSeq !== seq) return true;
      const activeTeacherId = getCurrentTeacherId();
      if (expectedTeacherId !== null && activeTeacherId !== expectedTeacherId) return true;
      return false;
    };

    const failOpenWindows = () => {
      if (isStale()) return;
      const openWindows = useWindowStore.getState().windows;
      set(state => {
        const nextStates: Record<string, WindowAccessEntry> = { ...state.windowStates };
        for (const win of openWindows) {
          const prev = state.windowStates[win.id];
          nextStates[win.id] = {
            status: "error",
            wasAuthorized: prev?.wasAuthorized ?? false,
            revalidating: false
          };
        }
        return {
          snapshotStatus: "error",
          tabSuspended: false,
          windowStates: nextStates
        };
      });
    };

    try {
      const response = await fetch("/api/feature-access", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store"
      });
      if (isStale()) return;

      const data = await response.json().catch(() => null);
      if (isStale()) return;

      if (response.status === 401) {
        get().reset();
        handleExpiredTeacherSession();
        return;
      }
      if (response.status === 403 && data?.code === "IP_LOGIN_BLOCKED") {
        get().reset();
        cookieStorage.clearAll();
        exitBlockedSession();
        return;
      }
      if (!response.ok || !isValidFeatureAccessSnapshot(data)) {
        failOpenWindows();
        return;
      }

      // 若客户端已知当前账号 ID，响应账号不匹配时丢弃，防止切换账号后串号放行。
      const activeTeacherId = getCurrentTeacherId();
      if (activeTeacherId && data.teacherId !== activeTeacherId) {
        return;
      }

      const allowedSet = new Set<string>(data.allowedFeatureKeys);
      const nextTrials: Record<string, FeatureTrialInfo> = {};
      for (const trial of data.trials ?? []) {
        nextTrials[trial.featureKey] = trial;
      }
      const syncedAt = Date.now();
      const openWindows = useWindowStore.getState().windows;
      const newlyAllowedContentKeys: string[] = [];

      set(state => {
        const nextStates: Record<string, WindowAccessEntry> = {};
        for (const win of openWindows) {
          const prev = state.windowStates[win.id];
          const descriptor = resolveFeatureForContentKey(win.contentKey);
          if (descriptor && allowedSet.has(descriptor.featureKey)) {
            if (!prev || prev.status !== "allowed") {
              newlyAllowedContentKeys.push(win.contentKey);
            }
            nextStates[win.id] = {
              status: "allowed",
              wasAuthorized: true,
              revalidating: false
            };
          } else {
            nextStates[win.id] = {
              status: "denied",
              wasAuthorized: prev?.wasAuthorized ?? false,
              revalidating: false
            };
          }
        }
        return {
          teacherId: data.teacherId,
          snapshotStatus: "ready",
          allowedFeatureKeys: [...data.allowedFeatureKeys],
          trials: nextTrials,
          snapshotSyncedAt: syncedAt,
          version: data.version,
          tabSuspended: false,
          windowStates: nextStates
        };
      });

      for (const contentKey of newlyAllowedContentKeys) {
        trackFeatureOpen(contentKey);
      }
    } catch {
      failOpenWindows();
    }
  },

  handleFeatureDenied: (requestTeacherId, featureKey, details) => {
    const activeTeacherId = getCurrentTeacherId();
    // 晚到的旧账号 403 响应必须丢弃，不能影响切换后的新账号窗口。
    if (requestTeacherId && activeTeacherId && requestTeacherId !== activeTeacherId) {
      return;
    }
    if (requestTeacherId && !activeTeacherId) {
      return;
    }

    if (featureKey) {
      const openWindows = useWindowStore.getState().windows;
      set(state => {
        const nextAllowed = state.allowedFeatureKeys.filter(key => key !== featureKey);
        const nextTrials = { ...state.trials };
        if (details?.reason === TRIAL_EXPIRED_REASON) {
          nextTrials[featureKey] = {
            featureKey: featureKey as FeatureKey,
            expiresAt: details.expiredAt || state.trials[featureKey]?.expiresAt || new Date().toISOString(),
            status: "expired",
            remainingMs: 0
          };
        }
        const nextStates: Record<string, WindowAccessEntry> = { ...state.windowStates };
        for (const win of openWindows) {
          const descriptor = resolveFeatureForContentKey(win.contentKey);
          if (descriptor?.featureKey === featureKey) {
            const prev = state.windowStates[win.id];
            nextStates[win.id] = {
              status: "denied",
              wasAuthorized: prev?.wasAuthorized ?? true,
              revalidating: false
            };
          }
        }
        return {
          allowedFeatureKeys: nextAllowed,
          trials: nextTrials,
          windowStates: nextStates
        };
      });
    }

    void get().refreshSnapshot({ expectedTeacherId: activeTeacherId, trigger: "api-403" });
  },

  setTabSuspended: suspended => {
    set({ tabSuspended: suspended });
  },

  hasFeature: featureKey => {
    const state = get();
    return state.snapshotStatus === "ready" && state.allowedFeatureKeys.includes(featureKey);
  },

  clearWindowState: windowId => {
    set(state => {
      if (!(windowId in state.windowStates)) return state;
      const nextStates = { ...state.windowStates };
      delete nextStates[windowId];
      return { windowStates: nextStates };
    });
  },

  reset: () => {
    set(state => ({
      teacherId: null,
      snapshotStatus: "idle",
      allowedFeatureKeys: [],
      trials: {},
      snapshotSyncedAt: null,
      version: null,
      requestSeq: state.requestSeq + 1,
      tabSuspended: false,
      windowStates: {}
    }));
  }
}));

// 监听教师账号切换或退出：同步清空内存权限快照、递增请求序号并关闭旧账号窗口。
useAuthStore.subscribe((state, prev) => {
  const prevId = prev.user?.id ?? null;
  const nextId = state.user?.id ?? null;
  if (prevId !== nextId) {
    useFeatureAccessStore.getState().reset();
    if (prevId !== null) {
      useWindowStore.getState().closeAllWindows();
    }
  }
});

// 监听所有窗口打开/还原/关闭入口（菜单、任务栏、便签多窗、草稿恢复或直接调用 store），确保统一校验。
useWindowStore.subscribe((state, prev) => {
  const prevMap = new Map(prev.windows.map(w => [w.id, w]));
  const currentIds = new Set(state.windows.map(w => w.id));
  const store = useFeatureAccessStore.getState();

  for (const prevWin of prev.windows) {
    if (!currentIds.has(prevWin.id)) {
      store.clearWindowState(prevWin.id);
    }
  }

  for (const win of state.windows) {
    const prevWin = prevMap.get(win.id);
    if (!prevWin) {
      void store.beginWindowCheck(win.id, win.contentKey, false);
    } else if (
      (prevWin.state === "minimized" && win.state !== "minimized") ||
      (win.checkNonce !== undefined && win.checkNonce !== prevWin.checkNonce)
    ) {
      void store.beginWindowCheck(win.id, win.contentKey, true);
    }
  }
});
