import {
  getNimiShell,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeResult,
} from "@nimiplatform/app-shell";
import type {
  NimiLocalAppFunctionTool,
  NimiLocalAppTextMessage,
  NimiLocalAppTextTurnEvent,
  NimiLocalAppTextTurnInput,
  NimiLocalAppTextTurnItem,
} from "@nimiplatform/sdk/app";
import type {
  NimiJsonObject,
  NimiJsonValue,
  NimiUsage,
} from "@nimiplatform/sdk/contracts";
import type {
  FinishReason,
  ModelErrorCategory,
  ModelEvent,
  ModelMessage,
  ModelRequest,
  NormalizedUsage,
  SerializedModelError,
} from "@narralume/llm";

import type {
  KernelModelCancelMessage,
  KernelModelDoneMessage,
  KernelModelEmbedRequestMessage,
  KernelModelEmbedResultMessage,
  KernelModelEventMessage,
  KernelModelStreamRequestMessage,
  NimiTextSlotId,
} from "../kernel/nimi-bridge-protocol";
import {
  formatConnectionRequiredMessage,
  guardNimiRuntime,
  resolveEffectiveTextSlotId,
} from "./env";

const MAX_NIMI_MESSAGES = 128;
const MAX_NIMI_TOOLS = 64;

export interface MainThreadModelBridgeDeps {
  postToWorker(
    message:
      | KernelModelEventMessage
      | KernelModelDoneMessage
      | KernelModelEmbedResultMessage,
  ): void;
  requireRuntime?: (
    options: NimiRequireRuntimeOptions,
  ) => Promise<NimiRequireRuntimeResult>;
}

interface ActiveModelCall {
  cancel: () => void;
}

/**
 * Main-thread bridge that owns `@nimiplatform/app-shell` & SDK `scope` model
 * execution on behalf of the dedicated SQLite/Harness Worker.
 *
 * - Validates Nimi connection + slot readiness on demand via `requireNimiRuntime`.
 * - Streams `text.generate` deltas, reasoning summaries, tool calls, usage, and
 *   explicit terminal states (`completed` / `failed` / `cancelled`) back to Worker.
 * - Executes optional `text.embed` silently (never pops a modal for unset
 *   optional embedding slots).
 * - Immediately cancels every active call on worker cancel, scope abort,
 *   revocation, or sign-out.
 */
export class NimiMainThreadModelBridge {
  private readonly activeCalls = new Map<string, ActiveModelCall>();
  private readonly requireRuntime: (
    options: NimiRequireRuntimeOptions,
  ) => Promise<NimiRequireRuntimeResult>;

  constructor(private readonly deps: MainThreadModelBridgeDeps) {
    this.requireRuntime = deps.requireRuntime ?? guardNimiRuntime;
  }

  handleStreamRequest(message: KernelModelStreamRequestMessage): void {
    void this.runStreamRequest(message);
  }

  handleCancel(message: KernelModelCancelMessage): void {
    const active = this.activeCalls.get(message.requestId);
    if (!active) return;
    this.activeCalls.delete(message.requestId);
    active.cancel();
  }

  handleEmbedRequest(message: KernelModelEmbedRequestMessage): void {
    void this.runEmbedRequest(message);
  }

  abortAll(reason = "Nimi session disconnected or revoked"): void {
    const calls = [...this.activeCalls.entries()];
    this.activeCalls.clear();
    for (const [requestId, call] of calls) {
      try {
        call.cancel();
      } catch {
        // Best-effort cancellation on teardown.
      }
      this.deps.postToWorker({
        type: "nimi:model:event",
        requestId,
        event: {
          type: "error",
          error: {
            category: "cancelled",
            code: NIMI_CONNECTION_REQUIRED_REASON_CODE,
            message: reason,
            retryable: false,
          },
        },
      });
      this.deps.postToWorker({ type: "nimi:model:done", requestId });
    }
  }

  private async runStreamRequest(
    message: KernelModelStreamRequestMessage,
  ): Promise<void> {
    const { requestId, purpose, request } = message;
    const shell = getNimiShell();
    const effectiveSlotId = resolveEffectiveTextSlotId(shell, message.slotId);
    const featureLabel = featureLabelForPurpose(purpose);

    const guard = await this.requireRuntime({
      feature: featureLabel,
      action: "ai",
      slotId: effectiveSlotId,
    });
    if (!guard.ok) {
      this.emitStreamError(requestId, {
        category: "cancelled",
        code: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        message: formatConnectionRequiredMessage(
          guard.reason,
          featureLabel,
          guard.slotId ?? effectiveSlotId,
        ),
        retryable: false,
      });
      return;
    }

    const scope = guard.scope;
    if (scope.signal.aborted) {
      this.emitStreamError(requestId, {
        category: "authentication",
        code: "NIMI_SCOPE_ABORTED",
        message: "Nimi session expired or was revoked before dispatch.",
        retryable: false,
      });
      return;
    }

    let input: NimiLocalAppTextTurnInput;
    try {
      input = toNimiTextTurnInput(request, effectiveSlotId);
    } catch (error) {
      this.emitStreamError(requestId, {
        category: "invalid_request",
        code: "NIMI_INPUT_INVALID",
        message:
          error instanceof Error
            ? error.message
            : "Invalid model request payload",
        retryable: false,
      });
      return;
    }

    let canceled = false;
    let subscriptionCancel: (() => Promise<void>) | null = null;
    const cancelCall = () => {
      canceled = true;
      void subscriptionCancel?.().catch(() => undefined);
    };
    this.activeCalls.set(requestId, { cancel: cancelCall });
    const onScopeAbort = () => cancelCall();
    scope.signal.addEventListener("abort", onScopeAbort, { once: true });

    let partialText = "";
    let sawTerminal = false;
    let startedEmitted = false;
    const dispatchedAt = Date.now();

    try {
      const stream = await scope.client.ai.text.streamTurn(input);
      subscriptionCancel = () => stream.cancel();
      if (canceled || scope.signal.aborted) {
        await stream.cancel().catch(() => undefined);
        this.emitStreamError(requestId, {
          category: "cancelled",
          code: "model.cancelled",
          message: "Model call cancelled",
          retryable: false,
        });
        return;
      }

      for await (const event of stream) {
        if (canceled || scope.signal.aborted) {
          await stream.cancel().catch(() => undefined);
          this.emitStreamError(requestId, {
            category: "cancelled",
            code: "model.cancelled",
            message: "Model call cancelled",
            retryable: false,
            ...(partialText ? { partialText } : {}),
          });
          return;
        }
        if (!startedEmitted) {
          startedEmitted = true;
          this.deps.postToWorker({
            type: "nimi:model:event",
            requestId,
            event: {
              type: "response.started",
              responseId: event.traceId,
              timeToFirstTokenMs: Date.now() - dispatchedAt,
            },
            slotMeta: {
              slotId: effectiveSlotId,
              modelName:
                shell?.getSlotState(effectiveSlotId)?.modelName ??
                `nimi:${effectiveSlotId}`,
            },
          });
        }
        const mapped = mapNimiTurnEvent(event, partialText, dispatchedAt);
        if (event.type === "delta") {
          partialText += event.text;
        }
        for (const outEvent of mapped.events) {
          this.deps.postToWorker({
            type: "nimi:model:event",
            requestId,
            event: outEvent,
            ...(mapped.configuration
              ? {
                  slotMeta: {
                    slotId: effectiveSlotId,
                    revision: mapped.configuration.revision,
                    modelName:
                      shell?.getSlotState(effectiveSlotId)?.modelName ??
                      `nimi:${effectiveSlotId}`,
                  },
                }
              : {}),
          });
        }
        if (mapped.terminal) {
          sawTerminal = true;
          break;
        }
      }

      if (!sawTerminal) {
        this.emitStreamError(requestId, {
          category: "stream_interrupted",
          code: "model.stream_incomplete",
          message:
            "Nimi Runtime stream ended without a terminal completion or failure event.",
          retryable: false,
          ...(partialText ? { partialText } : {}),
        });
        return;
      }
      this.deps.postToWorker({ type: "nimi:model:done", requestId });
    } catch (error) {
      if (!sawTerminal) {
        this.emitStreamError(
          requestId,
          normalizeMainThreadModelError(error, canceled, partialText),
        );
      }
    } finally {
      scope.signal.removeEventListener("abort", onScopeAbort);
      this.activeCalls.delete(requestId);
    }
  }

  private async runEmbedRequest(
    message: KernelModelEmbedRequestMessage,
  ): Promise<void> {
    const { requestId, purpose, inputs } = message;
    // Optional embeddings must stay silent so an unset embedding slot degrades
    // cleanly to FTS/entity retrieval without popping Nimi Center mid-run.
    const guard = await this.requireRuntime({
      feature: "Semantic Recall",
      action: "ai",
      slotId: "embedding",
      silent: true,
    });
    if (!guard.ok) {
      this.deps.postToWorker({
        type: "nimi:model:embed:result",
        requestId,
        ok: false,
        error: {
          category: "cancelled",
          code: NIMI_CONNECTION_REQUIRED_REASON_CODE,
          message: `Embedding slot unavailable (${guard.reason})`,
          retryable: false,
        },
      });
      return;
    }

    const controller = new AbortController();
    const scope: NimiAppScope = guard.scope;
    const onScopeAbort = () => controller.abort(scope.signal.reason);
    scope.signal.addEventListener("abort", onScopeAbort, { once: true });
    this.activeCalls.set(requestId, {
      cancel: () => controller.abort("worker_cancelled"),
    });

    try {
      const response = await scope.client.ai.scenario.execute(
        {
          type: "text-embed",
          inputs: [...inputs],
          purpose: purpose.includes("query")
            ? "retrieval-query"
            : "retrieval-document",
        },
        {
          selection: { slotId: "embedding" },
          signal: controller.signal,
        },
      );
      if (response.output.type !== "text-embed") {
        throw new Error(
          `Unexpected scenario output type: ${response.output.type}`,
        );
      }
      this.deps.postToWorker({
        type: "nimi:model:embed:result",
        requestId,
        ok: true,
        vectors: response.output.vectors.map((vector) => [...vector]),
        spaceId: response.output.spaceId,
        usage: normalizeNimiUsage(response.output.usage),
      });
    } catch (error) {
      this.deps.postToWorker({
        type: "nimi:model:embed:result",
        requestId,
        ok: false,
        error: normalizeMainThreadModelError(error, controller.signal.aborted),
      });
    } finally {
      scope.signal.removeEventListener("abort", onScopeAbort);
      this.activeCalls.delete(requestId);
    }
  }

  private emitStreamError(
    requestId: string,
    error: SerializedModelError,
  ): void {
    this.deps.postToWorker({
      type: "nimi:model:event",
      requestId,
      event: { type: "error", error },
    });
    this.deps.postToWorker({ type: "nimi:model:done", requestId });
  }
}

export function toNimiTextTurnInput(
  request: ModelRequest,
  slotId: NimiTextSlotId,
): NimiLocalAppTextTurnInput {
  const messages: NimiLocalAppTextMessage[] = [];
  if (request.instructions?.trim()) {
    messages.push({
      role: "system",
      text: request.instructions,
    });
  }
  for (const message of request.messages) {
    const converted = convertModelMessage(message);
    if (converted) messages.push(converted);
  }
  if (messages.length === 0) {
    throw new Error("Model request contains no non-empty messages.");
  }
  if (messages.length > MAX_NIMI_MESSAGES) {
    throw new Error(
      `Model request has ${messages.length} messages, exceeding Nimi Runtime limit of ${MAX_NIMI_MESSAGES}.`,
    );
  }

  let tools: NimiLocalAppFunctionTool[] | undefined;
  if (request.tools && request.tools.length > 0) {
    if (request.tools.length > MAX_NIMI_TOOLS) {
      throw new Error(
        `Model request has ${request.tools.length} tools, exceeding Nimi Runtime limit of ${MAX_NIMI_TOOLS}.`,
      );
    }
    tools = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as NimiJsonObject,
    }));
  }

  const responseFormat =
    request.responseSchema && request.structuredMode !== "prompt"
      ? request.structuredMode === "json-mode"
        ? ({ type: "json-object" } as const)
        : ({
            type: "json-schema",
            name: request.responseSchema.name,
            schema: request.responseSchema.schema as NimiJsonObject,
            ...(request.responseSchema.description
              ? { description: request.responseSchema.description }
              : {}),
            ...(request.responseSchema.strict !== undefined
              ? { strict: request.responseSchema.strict }
              : {}),
          } as const)
      : undefined;

  const toolChoice =
    request.toolChoice === undefined
      ? undefined
      : typeof request.toolChoice === "string"
        ? request.toolChoice
        : ({ type: "tool", name: request.toolChoice.name } as const);

  const stop = request.stopSequences
    ?.map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return {
    selection: { slotId },
    messages,
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(typeof request.temperature === "number" &&
    Number.isFinite(request.temperature)
      ? { temperature: Math.max(0, Math.min(2, request.temperature)) }
      : {}),
    ...(typeof request.topP === "number" && Number.isFinite(request.topP)
      ? { topP: Math.max(0, Math.min(1, request.topP)) }
      : {}),
    ...(typeof request.maxOutputTokens === "number" &&
    Number.isFinite(request.maxOutputTokens) &&
    request.maxOutputTokens > 0
      ? { maxTokens: Math.floor(request.maxOutputTokens) }
      : {}),
    ...(stop && stop.length > 0 ? { stop } : {}),
  };
}

function convertModelMessage(
  message: ModelMessage,
): NimiLocalAppTextMessage | null {
  if (typeof message.content === "string") {
    if (!message.content.trim()) return null;
    const role = message.role === "tool" ? "user" : message.role;
    return { role, text: message.content };
  }

  if (message.role === "assistant") {
    const turnItems: NimiLocalAppTextTurnItem[] = [];
    for (const part of message.content) {
      if (part.type === "text" && part.text.length > 0) {
        turnItems.push({
          type: "output",
          output: { type: "text", text: part.text },
        });
      } else if (part.type === "tool-call") {
        turnItems.push({
          type: "output",
          output: {
            type: "tool-call",
            toolCall: {
              id: part.callId,
              name: part.name,
              arguments: part.arguments as NimiJsonValue,
            },
          },
        });
      } else if (part.type === "tool-result") {
        turnItems.push({
          type: "tool-result",
          toolResult: {
            toolCallId: part.callId,
            toolName: part.name ?? "tool",
            result: part.output as NimiJsonValue,
            ...(part.isError !== undefined ? { isError: part.isError } : {}),
          },
        });
      }
    }
    if (turnItems.length === 0) return null;
    return { role: "assistant", text: "", turnItems };
  }

  const text = message.content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "tool-result") {
        return typeof part.output === "string"
          ? part.output
          : JSON.stringify(part.output);
      }
      return JSON.stringify(part);
    })
    .filter((entry) => entry.trim().length > 0)
    .join("\n");
  if (!text.trim()) return null;
  return {
    role: message.role === "system" ? "system" : "user",
    text,
  };
}

export function mapNimiTurnEvent(
  event: NimiLocalAppTextTurnEvent,
  partialText: string,
  dispatchedAt: number,
): {
  events: ModelEvent[];
  terminal: boolean;
  configuration?: { slotId: string; revision: string };
} {
  switch (event.type) {
    case "delta":
      return {
        events: [{ type: "text.delta", text: event.text }],
        terminal: false,
      };
    case "reasoning-summary":
      return {
        events: [{ type: "reasoning.delta", text: event.text }],
        terminal: false,
      };
    case "reasoning-continuity":
      return { events: [], terminal: false };
    case "tool-call":
      return {
        events: [
          {
            type: "tool.completed",
            call: {
              callId: event.toolCall.id,
              name: event.toolCall.name,
              arguments: event.toolCall.arguments as never,
              rawArguments: JSON.stringify(event.toolCall.arguments),
            },
          },
        ],
        terminal: false,
      };
    case "completed": {
      const usage = normalizeNimiUsage(event.usage);
      const finishedAt = Date.now();
      return {
        events: [
          { type: "usage", usage },
          {
            type: "response.completed",
            finishReason: mapNimiFinishReason(event.finishReason),
            requestId: event.traceId,
            timing: {
              dispatchedAt,
              finishedAt,
              totalDurationMs: finishedAt - dispatchedAt,
            },
          },
        ],
        terminal: true,
        ...(event.configuration
          ? {
              configuration: {
                slotId: event.configuration.slotId,
                revision: event.configuration.revision,
              },
            }
          : {}),
      };
    }
    case "failed": {
      const category = classifyNimiReasonCode(event.reasonCode);
      const message = event.actionHint
        ? `${event.reasonCode}: ${event.actionHint}`
        : `Nimi model execution failed (${event.reasonCode})`;
      return {
        events: [
          {
            type: "error",
            error: {
              category,
              code: event.reasonCode,
              message,
              retryable: false,
              requestId: event.traceId,
              ...(partialText ? { partialText } : {}),
            },
          },
        ],
        terminal: true,
      };
    }
  }
}

export function normalizeNimiUsage(usage?: NimiUsage): NormalizedUsage {
  const inputTokens = usage?.promptTokens ?? 0;
  const outputTokens = usage?.completionTokens ?? 0;
  const totalTokens = usage?.totalTokens ?? inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedInputTokens: usage?.cachedInputTokens ?? 0,
    reasoningTokens: usage?.reasoningOutputTokens ?? 0,
  };
}

function mapNimiFinishReason(
  reason: "stop" | "length" | "tool-calls" | "content-filter",
): FinishReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool-calls":
      return "tool_calls";
    case "content-filter":
      return "content_filter";
  }
}

function classifyNimiReasonCode(reasonCode: string): ModelErrorCategory {
  const upper = reasonCode.toUpperCase().replace(/-/gu, "_");
  if (
    upper.includes("REVOK") ||
    upper.includes("AUTH") ||
    upper.includes("UNAUTHENTICATED")
  ) {
    return "authentication";
  }
  if (
    upper.includes("PERMISSION") ||
    upper.includes("DENIED") ||
    upper.includes("FORBIDDEN") ||
    upper.includes("PAUSED")
  ) {
    return "permission";
  }
  if (upper.includes("CANCEL")) return "cancelled";
  if (upper.includes("CONTEXT") || upper.includes("LENGTH")) {
    return "context_length";
  }
  if (upper.includes("CONTENT_FILTER") || upper.includes("SAFETY")) {
    return "content_filter";
  }
  if (upper.includes("INVALID") || upper.includes("SCHEMA")) {
    return "invalid_request";
  }
  if (upper.includes("TIMEOUT") || upper.includes("DEADLINE")) {
    return "timeout";
  }
  if (upper.includes("STREAM") || upper.includes("INTERRUPT")) {
    return "stream_interrupted";
  }
  return "server";
}

function normalizeMainThreadModelError(
  error: unknown,
  canceled: boolean,
  partialText?: string,
): SerializedModelError {
  if (canceled) {
    return {
      category: "cancelled",
      code: "model.cancelled",
      message: "Model call cancelled",
      retryable: false,
      ...(partialText ? { partialText } : {}),
    };
  }
  const errorRecord =
    error && typeof error === "object"
      ? (error as { reasonCode?: unknown; code?: unknown })
      : null;
  const reasonCode =
    typeof errorRecord?.reasonCode === "string"
      ? errorRecord.reasonCode
      : typeof errorRecord?.code === "string"
        ? errorRecord.code
        : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const category = reasonCode
    ? classifyNimiReasonCode(reasonCode)
    : /abort|cancel/iu.test(message)
      ? "cancelled"
      : /revok|unauth/iu.test(message)
        ? "authentication"
        : /permission|denied|paused/iu.test(message)
          ? "permission"
          : "stream_interrupted";
  return {
    category,
    ...(reasonCode ? { code: reasonCode } : {}),
    message,
    retryable: false,
    ...(partialText ? { partialText } : {}),
  };
}

function featureLabelForPurpose(purpose: string): string {
  const lower = purpose.toLocaleLowerCase();
  if (lower.includes("review") || lower.includes("check")) {
    return "Editorial Review";
  }
  if (lower.includes("plan") || lower.includes("outline")) {
    return "Story Planning";
  }
  if (lower.includes("revision") || lower.includes("edit")) {
    return "Manuscript Revision";
  }
  if (lower.includes("assistant")) {
    return "Project Assistant";
  }
  return "AI Writing";
}
