/*
 * **********************************************************************************************
 *  CopyRight (C) 2026 huangqinjia(flicoH)。
 *  Rights Reserved.
 *  其他任何个人、公司不得使用、复制、传播或修改或商业使用。
 * **********************************************************************************************
 * @Date: 2026-04-19
 * @LastEditors: flicoH
 * @LastEditTime: 2026-04-19
 */
import { exitBlockedSession } from "./blocked-session";
import { handleExpiredTeacherSession } from "./expired-teacher-session";
import { FEATURE_ACCESS_DENIED_CODE, inferFeatureKeyFromApiUrl } from "./feature-access";
import axios, { AxiosError, AxiosRequestConfig, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import { cookieStorage } from "./cookie";
import toast from "react-hot-toast";
import { useAuthStore } from "@/store/authStore";
import { useFeatureAccessStore } from "@/store/featureAccessStore";
import { useRequestLoadingStore } from "@/store/requestLoadingStore";
import { createUuid } from "@/lib/id";

type TeacherScopedRequestConfig = InternalAxiosRequestConfig & {
  __teacherId?: string | null;
};

const requestInstance = axios.create({
  // 认证 token 只存在于 HttpOnly Cookie，浏览器请求必须经过同源 Next BFF。
  baseURL: "",
  timeout: 10000,
  headers: {
    "Content-Type": "application/json"
  }
});

const DEDUPE_KEEP_ALIVE_MS = 600;
const dedupedRequests = new Map<string, { promise: Promise<unknown>; timer?: ReturnType<typeof setTimeout> }>();

function isAuthSubmitUrl(url = "") {
  return (
    url.includes("/api/login") ||
    url.includes("/api/register") ||
    url.includes("/api/forgot-password") ||
    url.includes("/api/change-password") ||
    url.includes("/api/bind-email")
  );
}

function stableStringify(value: unknown, seen = new WeakSet<object>()): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return JSON.stringify(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof URLSearchParams !== "undefined" && value instanceof URLSearchParams) return value.toString();
  if (typeof FormData !== "undefined" && value instanceof FormData) return "[form-data]";
  if (seen.has(value)) return "[circular]";

  seen.add(value);
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item, seen)).join(",")}]`;

  return `{${Object.keys(value)
    .sort()
    .map(key => `${key}:${stableStringify((value as Record<string, unknown>)[key], seen)}`)
    .join(",")}}`;
}

function createRequestKey(config: AxiosRequestConfig) {
  const method = (config.method || "GET").toUpperCase();
  return [
    method,
    config.baseURL || "",
    config.url || "",
    stableStringify(config.params),
    stableStringify(config.data)
  ].join("|");
}

function sendDedupedRequest<T = unknown, R = AxiosResponse<T>, D = unknown>(config: AxiosRequestConfig<D>) {
  // Binary bodies cannot share the generic FormData key: another photo or an
  // immediate retry must reach the server. Upload UIs already guard in-flight clicks.
  if (typeof FormData !== "undefined" && config.data instanceof FormData)
    return requestInstance.request<T, R, D>(config);
  const key = createRequestKey(config);
  const cached = dedupedRequests.get(key);
  if (cached) return cached.promise as Promise<R>;

  const promise = requestInstance.request<T, R, D>(config).finally(() => {
    const entry = dedupedRequests.get(key);
    if (entry?.promise !== promise) return;
    entry.timer = setTimeout(() => {
      if (dedupedRequests.get(key)?.promise === promise) dedupedRequests.delete(key);
    }, DEDUPE_KEEP_ALIVE_MS);
  });
  dedupedRequests.set(key, { promise });
  return promise;
}

function requestWithDedupe<T = unknown, R = AxiosResponse<T>, D = unknown>(
  configOrUrl: string | AxiosRequestConfig<D>,
  config?: AxiosRequestConfig<D>
) {
  return sendDedupedRequest<T, R, D>(typeof configOrUrl === "string" ? { ...config, url: configOrUrl } : configOrUrl);
}

function createMethodWithoutData(method: string) {
  return <T = unknown, R = AxiosResponse<T>, D = unknown>(url: string, config?: AxiosRequestConfig<D>) =>
    sendDedupedRequest<T, R, D>({ ...config, method, url });
}

function createMethodWithData(method: string) {
  return <T = unknown, R = AxiosResponse<T>, D = unknown>(url: string, data?: D, config?: AxiosRequestConfig<D>) =>
    sendDedupedRequest<T, R, D>({ ...config, method, url, data });
}

function startGlobalLoading(config: InternalAxiosRequestConfig) {
  // 记录发起请求时的账号标识，避免切换账号后晚到的 403 误伤新账号。
  (config as TeacherScopedRequestConfig).__teacherId = useAuthStore.getState().user?.id ?? null;
  // Axios serializes FormData into JSON under the shared JSON default. Clear
  // it before transformation so the browser can send bytes with its boundary.
  if (typeof FormData !== "undefined" && config.data instanceof FormData) config.headers.delete("Content-Type");
  if (!["get", "head"].includes((config.method || "get").toLowerCase()) && !config.headers["x-analytics-event-id"]) {
    config.headers["x-analytics-event-id"] = createUuid();
  }
  useRequestLoadingStore.getState().startRequest();
  return config;
}

function endGlobalLoading() {
  useRequestLoadingStore.getState().endRequest();
}

requestInstance.interceptors.request.use(startGlobalLoading, error => {
  endGlobalLoading();
  return Promise.reject(error);
});

// 响应拦截器：业务层直接拿 response.data，错误提示也在这里集中处理。
requestInstance.interceptors.response.use(
  (response: AxiosResponse) => {
    endGlobalLoading();
    return response.data;
  },
  (
    error: AxiosError<{ message?: string; code?: string; featureKey?: string; reason?: string; expiredAt?: string }>
  ) => {
    endGlobalLoading();
    const status = error.response?.status;
    const code = error.response?.data?.code;
    const message = error.response?.data?.message || error.message || "请求失败";

    // 登录/注册由表单统一提示服务端业务原因，避免全局提示与表单重复。
    if (isAuthSubmitUrl(error.config?.url)) {
      return Promise.reject(new Error(message));
    }

    if (status === 403 && code === "IP_LOGIN_BLOCKED") {
      useFeatureAccessStore.getState().reset();
      cookieStorage.clearAll();
      exitBlockedSession();
      return Promise.reject(new Error(message));
    }

    // 历史未绑定真实邮箱的教师调用业务接口时，触发前端强制绑定弹窗而不清除会话。
    if (status === 403 && code === "EMAIL_BINDING_REQUIRED") {
      useAuthStore.getState().setEmailBindingRequired(true);
      return Promise.reject(new Error(message));
    }

    // 功能级未授权：不清 Cookie、不触发 401 登出或重复通用提示，仅切换对应功能为受限态。
    if (status === 403 && code === FEATURE_ACCESS_DENIED_CODE) {
      const requestTeacherId = (error.config as TeacherScopedRequestConfig | undefined)?.__teacherId ?? null;
      const featureKey = error.response?.data?.featureKey || inferFeatureKeyFromApiUrl(error.config?.url);
      useFeatureAccessStore.getState().handleFeatureDenied(requestTeacherId, featureKey, {
        reason: error.response?.data?.reason ?? null,
        expiredAt: error.response?.data?.expiredAt ?? null
      });
      return Promise.reject(error);
    }

    if (status === 403 && code === "AI_REPORT_PERMISSION_DENIED") {
      return Promise.reject(error);
    }

    switch (status) {
      case 401:
        useFeatureAccessStore.getState().reset();
        handleExpiredTeacherSession();
        break;
      case 403:
        toast.error("没有权限访问");
        break;
      case 404:
        toast.error("请求资源不存在");
        break;
      case 500:
        toast.error("服务器内部错误");
        break;
      default:
        toast.error(message);
    }

    return Promise.reject(error);
  }
);

const request = Object.assign(requestWithDedupe, requestInstance, {
  request: requestWithDedupe,
  get: createMethodWithoutData("GET"),
  delete: createMethodWithoutData("DELETE"),
  head: createMethodWithoutData("HEAD"),
  options: createMethodWithoutData("OPTIONS"),
  post: createMethodWithData("POST"),
  put: createMethodWithData("PUT"),
  patch: createMethodWithData("PATCH")
}) as typeof requestInstance;

export default request;
