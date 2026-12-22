import {
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeReason,
  type NimiRequireRuntimeResult,
  type NimiShellElement,
} from "@nimiplatform/app-shell";

import { getLocale } from "../i18n";
import { classifyNimiSlotPosture } from "../kernel/nimi-bridge-protocol";

/**
 * Returns true when running inside a Nimi carrier build (`managed-web` or `web`).
 * `@nimiplatform/app-tools/vite` injects `__NIMI_APP_SHELL_BOOTSTRAP__` at build/serve
 * time; tests can also opt in via `globalThis.__NIMI_APP_SHELL_BOOTSTRAP__`.
 */
export function isNimiRuntimeBuild(): boolean {
  if (
    typeof globalThis !== "undefined" &&
    Boolean(
      (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown })
        .__NIMI_APP_SHELL_BOOTSTRAP__,
    )
  ) {
    return true;
  }
  if (
    typeof document !== "undefined" &&
    document.querySelector("nimi-shell") !== null
  ) {
    return true;
  }
  return import.meta.env?.VITE_NIMI_MODE === "1";
}

export class NimiConnectionRequiredError extends Error {
  readonly code = NIMI_CONNECTION_REQUIRED_REASON_CODE;
  readonly reason: NimiRequireRuntimeReason;
  readonly prompted: boolean;
  readonly slotId?: string;
  readonly feature?: string;

  constructor(
    result: NimiRequireRuntimeBlockedResult,
    options: { feature?: string } = {},
  ) {
    super(
      formatConnectionRequiredMessage(
        result.reason,
        options.feature,
        result.slotId,
      ),
    );
    this.name = "NimiConnectionRequiredError";
    this.reason = result.reason;
    this.prompted = result.prompted;
    if (result.slotId !== undefined) this.slotId = result.slotId;
    if (options.feature !== undefined) this.feature = options.feature;
  }
}

export function isNimiConnectionRequiredError(
  error: unknown,
): error is NimiConnectionRequiredError {
  if (error instanceof NimiConnectionRequiredError) return true;
  if (isNimiConnectionRequiredResult(error)) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; reasonCode?: unknown };
  return (
    record.code === NIMI_CONNECTION_REQUIRED_REASON_CODE ||
    record.reasonCode === NIMI_CONNECTION_REQUIRED_REASON_CODE ||
    record.code === "model.connection_required"
  );
}

export function formatConnectionRequiredMessage(
  reason: NimiRequireRuntimeReason,
  feature?: string,
  slotId?: string,
): string {
  const isZh = getLocale() === "zh-CN";
  if (reason === "slot-unconfigured" || reason === "slot-blocked") {
    const slotLabel = slotId ?? "writing";
    return isZh
      ? `请先在 Nimi Center 中为「${slotLabel}」槽位选择可用模型后再继续${feature ? `「${feature}」` : ""}。`
      : `Configure an available model for the "${slotLabel}" slot in Nimi Center before running ${feature ?? "this AI action"}.`;
  }
  if (reason === "revoked") {
    return isZh
      ? "Nimi PC 授权已撤销或暂停，请重新连接 Nimi PC 后再继续。"
      : "Your Nimi PC authorization was revoked or paused. Reconnect your Nimi PC to continue.";
  }
  if (reason === "connecting") {
    return isZh
      ? `正在连接你的 Nimi PC，请稍候再继续${feature ? `「${feature}」` : ""}。`
      : `Connecting to your Nimi PC. Wait for connection to finish before running ${feature ?? "this feature"}.`;
  }
  return isZh
    ? `使用${feature ? `「${feature}」` : "该功能"}需要先登录并连接你的 Nimi PC。`
    : `Sign in and connect your Nimi PC to use ${feature ?? "this feature"}.`;
}

export type RequireRuntimeFn = (
  options?: NimiRequireRuntimeOptions,
) => Promise<NimiRequireRuntimeResult>;

let customRequireRuntime: RequireRuntimeFn | null = null;

/** Test seam to inject a mock `requireNimiRuntime` without touching DOM globals. */
export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn;
}

export function resolveEffectiveTextSlotId(
  shell: NimiShellElement | null,
  requestedSlot: "writing" | "planning" | "review",
): "writing" | "planning" | "review" {
  if (requestedSlot === "writing" || !shell) return requestedSlot;
  const state = shell.getSlotState(requestedSlot);
  if (isNimiSlotReady(state)) return requestedSlot;
  const posture = classifyNimiSlotPosture(state);
  if (posture === "unset") {
    return "writing";
  }
  return requestedSlot;
}

export async function guardNimiRuntime(
  options: NimiRequireRuntimeOptions,
): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime;
  return fn(options);
}
