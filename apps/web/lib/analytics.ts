import { createUuid } from "@/lib/id";
import { resolveFeatureForContentKey } from "@/lib/feature-access";

/** 功能打开事件采用尽力上报，仅在权限校验通过后调用，不通过会弹出错误提示的业务请求封装。 */
export function trackFeatureOpen(contentKey: string) {
  const feature = resolveFeatureForContentKey(contentKey)?.featureKey;
  if (!feature || typeof window === "undefined") return;
  const eventId = createUuid();
  void fetch("/api/analytics/events", {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ feature, kind: "open", eventId })
  }).catch(() => {
    // 网络失败在此忽略，不中断课堂；到达后端后的写入失败由后端日志记录。
  });
}
