/**
 * M3 双驱动传输层：api.ts 的三个底层助手（requestJson / requestVoid /
 * 裸 fetch）经此分发——server 模式走相对路径 fetch（现状不变），local
 * 模式走内核 kernelRequest。
 *
 * 在 Nimi 双端构建（managed-web / web）中永久锁定浏览器 local 内核模式，
 * 绝不探测 /api/health（防止 SPA fallback 误判存在 Node 服务），也不启用
 * 上游 demo/trial 中继限制。
 */

import { isNimiRuntimeBuild } from "../nimi/env";

export type DriverMode = "server" | "local" | "pending";

const DRIVER_KEY = "narralume:driver";
const trialMode = !isNimiRuntimeBuild() && import.meta.env.VITE_TRIAL_MODE === "1";

let mode: DriverMode = "pending";
let probe: Promise<DriverMode> | null = null;
const modeListeners = new Set<(mode: DriverMode) => void>();

export function currentDriverMode(): DriverMode {
  if (isNimiRuntimeBuild()) return "local";
  return mode;
}

export function onDriverModeChange(
  listener: (mode: DriverMode) => void,
): () => void {
  modeListeners.add(listener);
  return () => modeListeners.delete(listener);
}

function setMode(next: DriverMode): void {
  if (mode === next) return;
  mode = next;
  for (const listener of modeListeners) listener(mode);
}

/** 测试辅助：重置探测缓存（仅用于单元测试）。 */
export function resetDriverModeForTests(): void {
  mode = "pending";
  probe = null;
}

/** 探测：Nimi 构建锁定 local；其余按显式覆盖或 /api/health 探测判定。 */
export function resolveDriverMode(): Promise<DriverMode> {
  if (isNimiRuntimeBuild()) {
    setMode("local");
    return Promise.resolve("local");
  }
  probe ??= (async () => {
    // Workers Static Assets 的 SPA fallback 会让不存在的 /api/health 也返回
    // index.html 200，不能用它推断存在 Node API。体验构建的架构固定为
    // 浏览器本地内核，因此在任何持久化覆盖与网络探测之前直接选 local。
    if (trialMode) {
      setMode("local");
      return "local";
    }
    const override = readOverride();
    if (override === "local" || override === "server") {
      setMode(override);
      return override;
    }
    if (typeof Worker === "undefined") {
      // 无 Worker 的宿主（旧浏览器 / 测试环境）跑不了本地内核，直接 server。
      setMode("server");
      return "server";
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        const response = await fetch("/api/health", {
          signal: controller.signal,
        });
        const contentType = response.headers.get("content-type") ?? "";
        const isJsonHealth =
          response.ok && contentType.toLowerCase().includes("application/json");
        setMode(isJsonHealth ? "server" : "local");
      } finally {
        clearTimeout(timer);
      }
    } catch {
      setMode("local");
    }
    return mode;
  })();
  return probe;
}

/** 显式切换（设置页入口，仅非 Nimi 模式生效）；清除则恢复自动探测。 */
export function setDriverOverride(next: "server" | "local" | null): void {
  if (isNimiRuntimeBuild()) return;
  if (next === null) {
    try {
      localStorage.removeItem(DRIVER_KEY);
    } catch {
      // localStorage 不可用时忽略——下次探测仍会执行。
    }
    return;
  }
  try {
    localStorage.setItem(DRIVER_KEY, next);
  } catch {
    // 同上。
  }
}

export function readDriverOverride(): "server" | "local" | null {
  if (isNimiRuntimeBuild()) return "local";
  return readOverride();
}

function readOverride(): "server" | "local" | null {
  try {
    const value = localStorage.getItem(DRIVER_KEY);
    if (value === "server" || value === "local") return value;
  } catch {
    // 隐私模式等场景 localStorage 可能不可用，退回探测。
  }
  return null;
}

/**
 * 分发前必须拿到的确定模式：Nimi 构建恒返回 local；其余等待探测结果。
 */
export async function requireResolvedMode(): Promise<"server" | "local"> {
  if (isNimiRuntimeBuild()) return "local";
  const resolved = await resolveDriverMode();
  return resolved === "pending" ? "server" : resolved;
}
