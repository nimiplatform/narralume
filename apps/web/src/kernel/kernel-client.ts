/**
 * M3/Nimi 内核主线程客户端：懒加载 kernel-worker，把 HTTP 形状的请求
 * （method + path + query + body）经 postMessage 送进内核，等待同 id
 * 响应；事件帧（type:"sse"）以回调集合分发，供 sse.ts 的 local 分支复用。
 *
 * 在 Nimi 模式下同时负责：
 * - 向 Worker 传递隔离的 OPFS SAHPool 名称（访客 / 账号隔离）与水合字节
 * - 托管 Worker↔Main 有类型模型桥（NimiMainThreadModelBridge）
 * - 转发数据库脏标记、WAL-checkpoint 导出、访客导入与退出/撤权 OPFS 清理
 */

import type { SqliteWalCheckpointResult } from "@narralume/persistence/browser";

import { getLocale, translate } from "../i18n";
import { isNimiRuntimeBuild } from "../nimi/env";
import { NimiMainThreadModelBridge } from "../nimi/model-bridge";
import {
  EMPTY_SLOT_AVAILABILITY,
  NIMI_KERNEL_WORKER_NAME,
  type KernelHttpResponseFrame,
  type KernelInboundMessage,
  type KernelLibrarySummary,
  type KernelOutboundMessage,
  type KernelStartupRecoverySummary,
  type NimiSlotAvailabilitySnapshot,
} from "./nimi-bridge-protocol";

export type KernelEventListener = (frame: string) => void;
export type KernelDirtyListener = (event: {
  mutationSeq: number;
  reason: string;
}) => void;
export type KernelRecoveryListener = (
  recovery: KernelStartupRecoverySummary,
) => void;

export interface KernelHttpError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

export interface KernelSessionConfig {
  readonly nimiMode: boolean;
  readonly poolName: string;
  readonly filename: string;
  readonly initialBytes?: Uint8Array | null;
  readonly slotStatus?: NimiSlotAvailabilitySnapshot;
}

let worker: Worker | null = null;
let bootPromise: Promise<void> | null = null;
let kernelLockPromise: Promise<void> | null = null;
let releaseKernelLock: (() => void) | null = null;
let sequence = 0;
let activeSessionConfig: KernelSessionConfig | null = null;
let activeModelBridge: NimiMainThreadModelBridge | null = null;
let preBootBarrier: Promise<void> | null = null;

const pending = new Map<
  string,
  {
    resolve: (frame: KernelHttpResponseFrame) => void;
    reject: (error: unknown) => void;
  }
>();

const pendingControl = new Map<
  string,
  {
    resolve: (frame: KernelOutboundMessage) => void;
    reject: (error: unknown) => void;
  }
>();

const listeners = new Set<KernelEventListener>();
const dirtyListeners = new Set<KernelDirtyListener>();
const recoveryListeners = new Set<KernelRecoveryListener>();

export function setKernelPreBootBarrier(barrier: Promise<void> | null): void {
  preBootBarrier = barrier;
}

export function configureKernelSession(config: KernelSessionConfig | null): void {
  activeSessionConfig = config;
}

export function getActiveKernelSessionConfig(): KernelSessionConfig | null {
  return activeSessionConfig;
}

export function onKernelDbDirty(listener: KernelDirtyListener): () => void {
  dirtyListeners.add(listener);
  return () => dirtyListeners.delete(listener);
}

export function onKernelStartupRecovery(
  listener: KernelRecoveryListener,
): () => void {
  recoveryListeners.add(listener);
  return () => recoveryListeners.delete(listener);
}

export function abortKernelModelCalls(reason?: string): void {
  activeModelBridge?.abortAll(reason);
}

export function updateWorkerSlotStatus(
  slotStatus: NimiSlotAvailabilitySnapshot,
): void {
  if (activeSessionConfig) {
    activeSessionConfig = { ...activeSessionConfig, slotStatus };
  }
  if (!worker) return;
  const message: KernelInboundMessage = {
    type: "nimi:slots:update",
    slotStatus,
  };
  worker.postMessage(message);
}

function failWorker(instance: Worker, error: Error): void {
  if (worker !== instance) return;
  activeModelBridge?.abortAll(error.message);
  activeModelBridge = null;
  instance.terminate();
  worker = null;
  bootPromise = null;
  releaseKernelLock?.();
  releaseKernelLock = null;
  kernelLockPromise = null;
  for (const entry of pending.values()) entry.reject(error);
  pending.clear();
  for (const entry of pendingControl.values()) entry.reject(error);
  pendingControl.clear();
}

function acquireKernelLock(poolName?: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.locks) {
    return Promise.resolve();
  }
  if (kernelLockPromise) return kernelLockPromise;
  const lockName = poolName
    ? `narralume-kernel:${poolName}`
    : "narralume-kernel";

  kernelLockPromise = new Promise<void>((resolve, reject) => {
    void navigator.locks
      .request(lockName, { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(new Error(translate(getLocale(), "components.kernel.lockBusy")));
          return;
        }
        resolve();
        return new Promise<void>((release) => {
          releaseKernelLock = release;
        });
      })
      .catch((error: unknown) => {
        kernelLockPromise = null;
        reject(error);
      });
  });
  return kernelLockPromise;
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const shouldUseNimiProtocol =
    activeSessionConfig !== null || isNimiRuntimeBuild();
  const instance = new Worker(new URL("./kernel-worker.ts", import.meta.url), {
    type: "module",
    name: shouldUseNimiProtocol
      ? NIMI_KERNEL_WORKER_NAME
      : "narralume-local-kernel",
  });

  if (shouldUseNimiProtocol) {
    const config: KernelSessionConfig = activeSessionConfig ?? {
      nimiMode: true,
      poolName: "narralume-guest",
      filename: "narralume-guest.sqlite",
      slotStatus: EMPTY_SLOT_AVAILABILITY,
    };
    activeModelBridge = new NimiMainThreadModelBridge({
      postToWorker: (message) => {
        if (worker === instance) {
          instance.postMessage(message);
        }
      },
    });
    const initBytesCopy = config.initialBytes
      ? new Uint8Array(config.initialBytes)
      : null;
    const initMessage: KernelInboundMessage = {
      type: "init",
      nimiMode: config.nimiMode,
      poolName: config.poolName,
      filename: config.filename,
      initialBytes: initBytesCopy,
      slotStatus: config.slotStatus ?? EMPTY_SLOT_AVAILABILITY,
    };
    if (initBytesCopy) {
      instance.postMessage(initMessage, [initBytesCopy.buffer]);
    } else {
      instance.postMessage(initMessage);
    }
    // Consume one-shot initialBytes so subsequent crash restarts reuse OPFS.
    if (activeSessionConfig?.initialBytes) {
      activeSessionConfig = { ...activeSessionConfig, initialBytes: null };
    }
  }

  instance.addEventListener(
    "message",
    (event: MessageEvent<KernelOutboundMessage>) => {
      const frame = event.data;
      if (!frame || typeof frame !== "object") return;
      if (frame.type === "sse") {
        for (const listener of listeners) {
          try {
            listener(frame.frame);
          } catch {
            // 单个订阅者异常不应中断其他订阅者。
          }
        }
        return;
      }
      if (frame.type === "response") {
        const entry = pending.get(frame.id);
        if (!entry) return;
        pending.delete(frame.id);
        entry.resolve(frame);
        return;
      }
      if (frame.type === "nimi:model:stream") {
        activeModelBridge?.handleStreamRequest(frame);
        return;
      }
      if (frame.type === "nimi:model:cancel") {
        activeModelBridge?.handleCancel(frame);
        return;
      }
      if (frame.type === "nimi:model:embed") {
        activeModelBridge?.handleEmbedRequest(frame);
        return;
      }
      if (frame.type === "nimi:db:dirty") {
        for (const listener of dirtyListeners) {
          try {
            listener({ mutationSeq: frame.mutationSeq, reason: frame.reason });
          } catch {
            // Ignore listener failures.
          }
        }
        return;
      }
      if (
        frame.type === "nimi:db:export:result" ||
        frame.type === "nimi:db:summary:result" ||
        frame.type === "nimi:guest:export-bundles:result" ||
        frame.type === "nimi:account:import-bundles:result" ||
        frame.type === "nimi:shutdown:result"
      ) {
        const entry = pendingControl.get(frame.id);
        if (!entry) return;
        pendingControl.delete(frame.id);
        entry.resolve(frame);
      }
    },
  );
  instance.addEventListener("messageerror", () =>
    failWorker(
      instance,
      new Error(translate(getLocale(), "components.kernel.deserializeFailed")),
    ),
  );
  instance.addEventListener("error", (event: ErrorEvent) =>
    failWorker(
      instance,
      new Error(
        event.message ||
          translate(getLocale(), "components.kernel.workerTerminated"),
      ),
    ),
  );
  worker = instance;
  return instance;
}

export interface BootKernelOptions {
  /**
   * Internal escape hatch for `NimiSessionController` while it owns and is
   * actively resolving the startup `preBootBarrier` (prevents circular deadlock
   * when booting the hydrated account Worker or inspecting guest drafts before
   * releasing external UI `kernelRequest` callers).
   */
  readonly bypassPreBootBarrier?: boolean;
}

/** 启动内核并等待 ready；失败（如 sahpool 被其他标签页占用）时 reject。 */
export function bootKernel(options?: BootKernelOptions): Promise<void> {
  if (!options?.bypassPreBootBarrier && preBootBarrier) {
    const barrier = preBootBarrier;
    return barrier.then(() => bootKernel());
  }
  bootPromise ??= (async () => {
    await acquireKernelLock(activeSessionConfig?.poolName);
    await new Promise<void>((resolve, reject) => {
      const instance = ensureWorker();
      // 模块级异常会让 Worker 静默死亡（error 事件都不发），用超时兜底。
      const timer = setTimeout(() => {
        failWorker(
          instance,
          new Error(translate(getLocale(), "components.kernel.bootTimeout")),
        );
        finish();
        reject(
          new Error(translate(getLocale(), "components.kernel.bootTimeout")),
        );
      }, 30_000);
      const finish = () => {
        clearTimeout(timer);
        instance.removeEventListener("message", onMessage);
        instance.removeEventListener("error", onError);
      };
      const onMessage = (event: MessageEvent<KernelOutboundMessage>) => {
        if (event.data?.type === "ready") {
          finish();
          if (event.data.recovery) {
            for (const listener of recoveryListeners) {
              try {
                listener(event.data.recovery);
              } catch {
                // Ignore listener error.
              }
            }
          }
          resolve();
        }
        if (event.data?.type === "fatal") {
          if (String(event.data.message).startsWith("boot:")) {
            console.warn("[kernel]", event.data.message);
            return;
          }
          finish();
          failWorker(instance, new Error(event.data.message));
          reject(new Error(event.data.message));
        }
      };
      const onError = (event: ErrorEvent) => {
        const message =
          event.message ||
          translate(getLocale(), "components.kernel.workerBootFailed");
        failWorker(instance, new Error(message));
        finish();
        reject(new Error(message));
      };
      instance.addEventListener("message", onMessage);
      instance.addEventListener("error", onError);
    });
  })().catch((error: unknown) => {
    bootPromise = null;
    releaseKernelLock?.();
    releaseKernelLock = null;
    kernelLockPromise = null;
    throw error;
  });
  return bootPromise;
}

async function sendControlMessage(
  message: Exclude<
    KernelInboundMessage,
    | { type: "init" }
    | { type: "request" }
    | { type: "nimi:slots:update" }
    | { type: "nimi:model:event" }
    | { type: "nimi:model:done" }
    | { type: "nimi:model:embed:result" }
  >,
  bootOptions?: BootKernelOptions,
): Promise<KernelOutboundMessage> {
  await bootKernel(bootOptions);
  const instance = ensureWorker();
  return new Promise<KernelOutboundMessage>((resolve, reject) => {
    pendingControl.set(message.id, { resolve, reject });
    instance.postMessage(message);
  });
}

export async function exportCheckpointedKernelDb(): Promise<{
  bytes: Uint8Array;
  checkpoint: SqliteWalCheckpointResult;
  summary: KernelLibrarySummary;
}> {
  const id = `ctrl-${(sequence += 1)}`;
  const reply = await sendControlMessage({ type: "nimi:db:export", id });
  if (reply.type !== "nimi:db:export:result" || !reply.ok) {
    throw new Error(
      reply.type === "nimi:db:export:result" && !reply.ok
        ? reply.error
        : "Failed to export checkpointed SQLite database",
    );
  }
  return {
    bytes: reply.bytes,
    checkpoint: reply.checkpoint,
    summary: reply.summary,
  };
}

export async function getKernelLibrarySummary(
  bootOptions?: BootKernelOptions,
): Promise<KernelLibrarySummary> {
  const id = `ctrl-${(sequence += 1)}`;
  const reply = await sendControlMessage(
    { type: "nimi:db:summary", id },
    bootOptions,
  );
  if (reply.type !== "nimi:db:summary:result" || !reply.ok) {
    throw new Error(
      reply.type === "nimi:db:summary:result" && !reply.ok
        ? reply.error
        : "Failed to query library summary",
    );
  }
  return reply.summary;
}

export async function exportGuestProjectBundles(
  bootOptions?: BootKernelOptions,
): Promise<readonly unknown[]> {
  const id = `ctrl-${(sequence += 1)}`;
  const reply = await sendControlMessage(
    {
      type: "nimi:guest:export-bundles",
      id,
    },
    bootOptions,
  );
  if (reply.type !== "nimi:guest:export-bundles:result" || !reply.ok) {
    throw new Error(
      reply.type === "nimi:guest:export-bundles:result" && !reply.ok
        ? reply.error
        : "Failed to export guest drafts",
    );
  }
  return reply.bundles;
}

export async function importBundlesIntoActiveKernel(
  bundles: readonly unknown[],
): Promise<readonly string[]> {
  const id = `ctrl-${(sequence += 1)}`;
  const reply = await sendControlMessage({
    type: "nimi:account:import-bundles",
    id,
    bundles,
  });
  if (reply.type !== "nimi:account:import-bundles:result" || !reply.ok) {
    throw new Error(
      reply.type === "nimi:account:import-bundles:result" && !reply.ok
        ? reply.error
        : "Failed to import guest drafts into account library",
    );
  }
  return reply.importedProjectIds;
}

/**
 * Cleanly shuts down the active kernel Worker (optionally wiping its isolated
 * OPFS SAHPool directory for sign-out / revocation / account switch / guest discard).
 */
export async function shutdownAndResetKernel(options: {
  wipePool: boolean;
  reason?: string;
}): Promise<void> {
  const current = worker;
  activeModelBridge?.abortAll(options.reason ?? "Nimi session switching");
  if (!current) {
    bootPromise = null;
    releaseKernelLock?.();
    releaseKernelLock = null;
    kernelLockPromise = null;
    return;
  }

  try {
    const id = `ctrl-${(sequence += 1)}`;
    await Promise.race([
      new Promise<void>((resolve) => {
        pendingControl.set(id, {
          resolve: () => resolve(),
          reject: () => resolve(),
        });
        current.postMessage({
          type: "nimi:shutdown",
          id,
          wipePool: options.wipePool,
        } satisfies KernelInboundMessage);
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
    ]);
  } finally {
    failWorker(
      current,
      new Error(options.reason ?? "Kernel worker restarted for session switch"),
    );
  }
}

function shutdownKernel(): void {
  if (worker) {
    failWorker(
      worker,
      new Error(translate(getLocale(), "components.kernel.pageClosed")),
    );
    return;
  }
  releaseKernelLock?.();
  releaseKernelLock = null;
  kernelLockPromise = null;
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", shutdownKernel);
}

/** 订阅内核事件帧（JSON 字符串，与 /api/events 的 SSE data 同构）。 */
export function addKernelEventListener(
  listener: KernelEventListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface KernelRequestInit {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string> | undefined;
  body?: unknown;
  headers?: Record<string, string> | undefined;
}

/** 内核形状的 HTTP 错误（已由 mapRouteError 映射为 ApiError 形状）。 */
export class KernelApiError extends Error {
  constructor(readonly payload: KernelHttpError) {
    super(payload.message);
    this.name = "KernelApiError";
  }
}

/**
 * 向内核发起一次 HTTP 形状请求。path 可带 ?query（与 fetch 一致），
 * 返回 {status, headers, body}；非 2xx 抛 KernelApiError。
 */
export async function kernelRequest(init: KernelRequestInit): Promise<{
  status: number;
  headers: Record<string, string>;
  body: unknown;
}> {
  await bootKernel();
  const instance = ensureWorker();
  const [pathname, search] = init.path.split("?");
  const query: Record<string, unknown> = {};
  if (search) {
    for (const [key, value] of new URLSearchParams(search)) {
      query[key] = value;
    }
  }
  for (const [key, value] of Object.entries(init.query ?? {})) {
    query[key] = value;
  }
  const id = `k${(sequence += 1)}`;
  const body =
    typeof init.body === "string" ? safeParseJson(init.body) : init.body;
  const frame = await new Promise<KernelHttpResponseFrame>(
    (resolve, reject) => {
      pending.set(id, { resolve, reject });
      instance.postMessage({
        type: "request",
        id,
        method: init.method,
        path: pathname,
        query,
        body,
        headers: init.headers ?? {},
      });
    },
  );
  if (!frame.ok) {
    const error = frame.error ?? {
      code: "internal",
      message: translate(getLocale(), "components.kernel.requestFailed"),
    };
    throw new KernelApiError({
      status: frame.status ?? 500,
      code: error.code,
      message: error.message,
      details: error.details,
    });
  }
  return {
    status: frame.status ?? 200,
    headers: frame.headers ?? {},
    body: frame.body,
  };
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
