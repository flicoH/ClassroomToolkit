export const FEATURE_ACCESS_DENIED_CODE = "FEATURE_ACCESS_DENIED";
export const FEATURE_ACCESS_DENIED_MESSAGE = "该账号暂未开通此功能，请联系系统管理员";
export const TRIAL_EXPIRED_REASON = "TRIAL_EXPIRED";
export const TRIAL_EXPIRED_MESSAGE = "该功能的 14 天试用已到期，请联系系统管理员开通";

export type FeatureKey =
  | "countdown"
  | "random-picker"
  | "students"
  | "task-stats"
  | "seating-chart"
  | "pet-points"
  | "gacha-machine"
  | "sticky-notes"
  | "semester-reports"
  | "subject-reports"
  | "feedback";

export interface ContentFeatureDescriptor {
  featureKey: FeatureKey;
  featureName: string;
}

export interface FeatureTrialInfo {
  featureKey: FeatureKey;
  expiresAt: string;
  status: "active" | "expired";
  remainingMs: number;
}

export interface FeatureAccessSnapshot {
  teacherId: string;
  allowedFeatureKeys: string[];
  version: number;
  serverNow?: string;
  trials?: FeatureTrialInfo[];
}

/** 集中维护桌面窗口 contentKey（含隐藏旧报告入口）到后端稳定功能标识的映射。 */
export const CONTENT_KEY_FEATURE_MAP: Record<string, ContentFeatureDescriptor> = {
  countdown: { featureKey: "countdown", featureName: "计时器" },
  randomPicker: { featureKey: "random-picker", featureName: "随机点名" },
  studentManagement: { featureKey: "students", featureName: "学生管理" },
  taskStats: { featureKey: "task-stats", featureName: "任务统计" },
  seatingChart: { featureKey: "seating-chart", featureName: "座位表" },
  petPoints: { featureKey: "pet-points", featureName: "宠物积分" },
  gachaMachine: { featureKey: "gacha-machine", featureName: "扭蛋机" },
  stickyNotes: { featureKey: "sticky-notes", featureName: "便签" },
  stickyNotesList: { featureKey: "sticky-notes", featureName: "便签" },
  semesterReports: { featureKey: "semester-reports", featureName: "学期报告" },
  semesterReportsV2: { featureKey: "semester-reports", featureName: "学期报告" },
  semesterReportStudio: { featureKey: "semester-reports", featureName: "学期报告" },
  subjectReports: { featureKey: "subject-reports", featureName: "学科报告" },
  feedback: { featureKey: "feedback", featureName: "意见反馈" }
};

export const FEATURE_NAME_MAP: Record<FeatureKey, string> = {
  countdown: "计时器",
  "random-picker": "随机点名",
  students: "学生管理",
  "task-stats": "任务统计",
  "seating-chart": "座位表",
  "pet-points": "宠物积分",
  "gacha-machine": "扭蛋机",
  "sticky-notes": "便签",
  "semester-reports": "学期报告",
  "subject-reports": "学科报告",
  feedback: "意见反馈"
};

/** 未知 contentKey 一律返回 null，禁止挂载任何业务组件。 */
export function resolveFeatureForContentKey(contentKey: string): ContentFeatureDescriptor | null {
  if (!contentKey || typeof contentKey !== "string") return null;
  if (contentKey === "stickyNoteQuick" || contentKey.startsWith("stickyNoteQuick-")) {
    return { featureKey: "sticky-notes", featureName: "便签" };
  }
  return Object.hasOwn(CONTENT_KEY_FEATURE_MAP, contentKey) ? CONTENT_KEY_FEATURE_MAP[contentKey]! : null;
}

/** 根据请求路径推断所属业务功能，作为服务端 403 缺少 featureKey 时的兜底映射。 */
export function inferFeatureKeyFromApiUrl(url?: string): FeatureKey | null {
  if (!url) return null;
  const path = url.split("?")[0] ?? "";
  if (path.startsWith("/api/countdown")) return "countdown";
  if (path.startsWith("/api/random-picker")) return "random-picker";
  if (path.startsWith("/api/classes")) return "students";
  if (path.startsWith("/api/task-stats")) return "task-stats";
  if (path.startsWith("/api/seating-charts")) return "seating-chart";
  if (path.startsWith("/api/pet-points")) return "pet-points";
  if (path.startsWith("/api/gacha-machine")) return "gacha-machine";
  if (path.startsWith("/api/sticky-notes")) return "sticky-notes";
  if (path.startsWith("/api/semester-reports")) return "semester-reports";
  if (path.startsWith("/api/subject-reports")) return "subject-reports";
  if (path.startsWith("/api/feedback")) return "feedback";
  return null;
}

function isValidFeatureTrial(item: unknown): item is FeatureTrialInfo {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  if (typeof record.featureKey !== "string" || !(record.featureKey in FEATURE_NAME_MAP)) return false;
  if (typeof record.expiresAt !== "string" || Number.isNaN(new Date(record.expiresAt).getTime())) return false;
  if (record.status !== "active" && record.status !== "expired") return false;
  if (typeof record.remainingMs !== "number" || !Number.isFinite(record.remainingMs) || record.remainingMs < 0) {
    return false;
  }
  return true;
}

/** 严格校验权限快照响应结构，防止新 Web 配旧后端返回未知格式时误放行。 */
export function isValidFeatureAccessSnapshot(value: unknown): value is FeatureAccessSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.teacherId !== "string" || !record.teacherId.trim()) return false;
  if (!Array.isArray(record.allowedFeatureKeys)) return false;
  if (!record.allowedFeatureKeys.every(item => typeof item === "string" && item.trim().length > 0)) return false;
  if (typeof record.version !== "number" || !Number.isInteger(record.version) || record.version < 0) return false;
  if (record.trials !== undefined && (!Array.isArray(record.trials) || !record.trials.every(isValidFeatureTrial))) {
    return false;
  }
  return true;
}

/** 基于最近一次服务端快照时间计算实时剩余试用毫秒，避免客户端系统时钟偏差。 */
export function getLiveTrialRemainingMs(trial: FeatureTrialInfo, syncedAt: number | null, nowMs = Date.now()): number {
  if (trial.status === "expired" || trial.remainingMs <= 0) return 0;
  if (syncedAt === null) return trial.remainingMs;
  const elapsed = Math.max(0, nowMs - syncedAt);
  return Math.max(0, trial.remainingMs - elapsed);
}

/** 格式化试用剩余时长（如“13 天 22 小时”“5 小时 12 分钟”）。 */
export function formatRemainingTrialDuration(remainingMs: number): string {
  if (remainingMs <= 0) return "已到期";
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return "不足 1 分钟";
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  return `${minutes} 分钟`;
}

/** 桌面图标角标使用的简短剩余天数文案。 */
export function formatShortTrialBadge(remainingMs: number): string {
  if (remainingMs <= 0) return "试用已到期";
  const days = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
  return days <= 1 ? "试用 <1天" : `试用 ${days}天`;
}

/** 格式化试用到期时间（本地 YYYY-MM-DD HH:mm）。 */
export function formatTrialDateTime(iso?: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
