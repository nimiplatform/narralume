import type {
  ModelEvent,
  ModelRequest,
  NormalizedUsage,
  SerializedModelError,
} from "@narralume/llm";
import type { SqliteWalCheckpointResult } from "@narralume/persistence/browser";
import type { RouteMethod } from "@narralume/services";

export const NIMI_KERNEL_WORKER_NAME = "narralume-nimi-kernel";

export type NimiTextSlotId = "writing" | "planning" | "review";
export type NimiAiSlotId = NimiTextSlotId | "embedding";

export type ClassifiedNimiSlotPosture = "unset" | "ready" | "blocked";

/**
 * Classifies `@nimiplatform/app-shell` `NimiShellSlotState` posture identically
 * to `nimi-shell.ts`'s `classifySlotPosture`:
 * - `"unset"`: missing, `posture === "not-configured"`, or `source === "unset"`
 * - `"ready"`: `ready === true` when present, or strictly `"local-configured" | "cloud-configured" | "external-configured"`
 * - `"blocked"`: `ready === false` (e.g. retained transient disconnect) or any unavailable/blocked posture
 */
export function classifyNimiSlotPosture(
  state:
    | {
        readonly source?: string;
        readonly posture?: string;
        readonly ready?: boolean;
      }
    | null
    | undefined,
): ClassifiedNimiSlotPosture {
  if (
    !state ||
    state.posture === "not-configured" ||
    state.source === "unset"
  ) {
    return "unset";
  }
  if (typeof state.ready === "boolean") {
    return state.ready ? "ready" : "blocked";
  }
  if (
    state.posture === "local-configured" ||
    state.posture === "cloud-configured" ||
    state.posture === "external-configured"
  ) {
    return "ready";
  }
  return "blocked";
}

export interface NimiSlotMetadata {
  readonly modelName: string;
  readonly source: string;
  readonly posture: string;
  readonly ready?: boolean;
}

export interface NimiSlotAvailabilitySnapshot {
  readonly connected?: boolean;
  readonly writingConfigured: boolean;
  readonly planningConfigured: boolean;
  readonly reviewConfigured: boolean;
  readonly embeddingConfigured: boolean;
  readonly slotModels: Partial<Record<NimiAiSlotId, NimiSlotMetadata>>;
}

export const EMPTY_SLOT_AVAILABILITY: NimiSlotAvailabilitySnapshot = {
  connected: false,
  writingConfigured: false,
  planningConfigured: false,
  reviewConfigured: false,
  embeddingConfigured: false,
  slotModels: {},
};

export interface KernelLibrarySummary {
  readonly migration: number;
  readonly projectCount: number;
  readonly projectTitles: readonly string[];
  readonly documentCount: number;
  readonly versionCount: number;
  readonly annotationCount: number;
  readonly openSuggestionCount: number;
  readonly interruptedRunCount: number;
}

export interface KernelStartupRecoverySummary {
  readonly interruptedRuns: number;
  readonly interruptedSteps: number;
  readonly pausedQueuedRuns: number;
  readonly pausedAutopilotSessions: number;
  readonly interruptedCalls: number;
  readonly interruptedStreams: number;
}

export interface KernelHttpRequestMessage {
  readonly type: "request";
  readonly id: string;
  readonly method: RouteMethod;
  readonly path: string;
  readonly query: Record<string, unknown>;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

export interface KernelInitMessage {
  readonly type: "init";
  readonly nimiMode: boolean;
  readonly poolName: string;
  readonly filename: string;
  readonly initialBytes?: Uint8Array | null;
  readonly slotStatus?: NimiSlotAvailabilitySnapshot;
}

export interface KernelSlotsUpdateMessage {
  readonly type: "nimi:slots:update";
  readonly slotStatus: NimiSlotAvailabilitySnapshot;
}

export interface KernelDbExportMessage {
  readonly type: "nimi:db:export";
  readonly id: string;
}

export interface KernelDbSummaryMessage {
  readonly type: "nimi:db:summary";
  readonly id: string;
}

export interface KernelGuestExportBundlesMessage {
  readonly type: "nimi:guest:export-bundles";
  readonly id: string;
}

export interface KernelAccountImportBundlesMessage {
  readonly type: "nimi:account:import-bundles";
  readonly id: string;
  readonly bundles: readonly unknown[];
}

export interface KernelShutdownMessage {
  readonly type: "nimi:shutdown";
  readonly id: string;
  readonly wipePool: boolean;
}

export interface KernelModelEventMessage {
  readonly type: "nimi:model:event";
  readonly requestId: string;
  readonly event: ModelEvent;
  readonly slotMeta?: {
    readonly slotId: NimiTextSlotId;
    readonly revision?: string;
    readonly modelName?: string;
  };
}

export interface KernelModelDoneMessage {
  readonly type: "nimi:model:done";
  readonly requestId: string;
}

export type KernelModelEmbedResultMessage =
  | {
      readonly type: "nimi:model:embed:result";
      readonly requestId: string;
      readonly ok: true;
      readonly vectors: number[][];
      readonly spaceId: string;
      readonly usage: NormalizedUsage;
    }
  | {
      readonly type: "nimi:model:embed:result";
      readonly requestId: string;
      readonly ok: false;
      readonly error: SerializedModelError;
    };

export type KernelInboundMessage =
  | KernelInitMessage
  | KernelHttpRequestMessage
  | KernelSlotsUpdateMessage
  | KernelDbExportMessage
  | KernelDbSummaryMessage
  | KernelGuestExportBundlesMessage
  | KernelAccountImportBundlesMessage
  | KernelShutdownMessage
  | KernelModelEventMessage
  | KernelModelDoneMessage
  | KernelModelEmbedResultMessage;

export interface KernelModelStreamRequestMessage {
  readonly type: "nimi:model:stream";
  readonly requestId: string;
  readonly slotId: NimiTextSlotId;
  readonly purpose: string;
  readonly request: ModelRequest;
}

export interface KernelModelCancelMessage {
  readonly type: "nimi:model:cancel";
  readonly requestId: string;
}

export interface KernelModelEmbedRequestMessage {
  readonly type: "nimi:model:embed";
  readonly requestId: string;
  readonly purpose: string;
  readonly inputs: readonly string[];
}

export interface KernelDbDirtyMessage {
  readonly type: "nimi:db:dirty";
  readonly mutationSeq: number;
  readonly reason: string;
}

export type KernelDbExportResultMessage =
  | {
      readonly type: "nimi:db:export:result";
      readonly id: string;
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly checkpoint: SqliteWalCheckpointResult;
      readonly summary: KernelLibrarySummary;
    }
  | {
      readonly type: "nimi:db:export:result";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
    };

export type KernelDbSummaryResultMessage =
  | {
      readonly type: "nimi:db:summary:result";
      readonly id: string;
      readonly ok: true;
      readonly summary: KernelLibrarySummary;
    }
  | {
      readonly type: "nimi:db:summary:result";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
    };

export type KernelGuestExportBundlesResultMessage =
  | {
      readonly type: "nimi:guest:export-bundles:result";
      readonly id: string;
      readonly ok: true;
      readonly bundles: readonly unknown[];
    }
  | {
      readonly type: "nimi:guest:export-bundles:result";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
    };

export type KernelAccountImportBundlesResultMessage =
  | {
      readonly type: "nimi:account:import-bundles:result";
      readonly id: string;
      readonly ok: true;
      readonly importedProjectIds: readonly string[];
    }
  | {
      readonly type: "nimi:account:import-bundles:result";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
    };

export type KernelShutdownResultMessage =
  | {
      readonly type: "nimi:shutdown:result";
      readonly id: string;
      readonly ok: true;
    }
  | {
      readonly type: "nimi:shutdown:result";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
    };

export interface KernelHttpResponseFrame {
  readonly type: "response";
  readonly id: string;
  readonly ok: boolean;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly error?: { code: string; message: string; details?: unknown };
}

export type KernelOutboundMessage =
  | KernelHttpResponseFrame
  | { readonly type: "ready"; readonly recovery?: KernelStartupRecoverySummary }
  | { readonly type: "fatal"; readonly message: string }
  | { readonly type: "sse"; readonly frame: string }
  | KernelModelStreamRequestMessage
  | KernelModelCancelMessage
  | KernelModelEmbedRequestMessage
  | KernelDbDirtyMessage
  | KernelDbExportResultMessage
  | KernelDbSummaryResultMessage
  | KernelGuestExportBundlesResultMessage
  | KernelAccountImportBundlesResultMessage
  | KernelShutdownResultMessage;
