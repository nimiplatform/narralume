import { randomUuid, sha256Hex } from "@narralume/domain";
import type {
  NarrativeRun,
  NarrativeRunStep,
  RunBudgetUsage,
  RunStepError,
} from "@narralume/domain";
import {
  collectModelEvents,
  generateStructured,
  ModelError,
  ModelGateway,
  StructuredOutputError,
  type JsonSchemaContract,
  type ModelAdapter,
  type ModelEvent,
  type ModelRequest,
  type NormalizedUsage,
  type StreamOptions,
  type StructuredValidator,
} from "@narralume/llm";
import type {
  NarrativeEmbeddingResult,
  NarrativeModelClient,
  NarrativeStructuredResult,
  NarrativeTextResult,
} from "@narralume/narrative";
import {
  NIMI_RUNTIME_CREDENTIAL_SENTINEL,
  NIMI_RUNTIME_PROVIDER_ID,
  sanitizeDatabaseCredentials,
  SqliteAssignmentRepository,
  SqliteLlmCallRepository,
  SqliteModelAssignmentSnapshotRepository,
  SqliteModelRepository,
  SqliteProviderRepository,
  type AssignmentRole,
  type NarrativeDatabase,
} from "@narralume/persistence/browser";

import {
  classifyNimiSlotPosture,
  EMPTY_SLOT_AVAILABILITY,
  type KernelModelDoneMessage,
  type KernelModelEmbedResultMessage,
  type KernelModelEventMessage,
  type NimiAiSlotId,
  type NimiSlotAvailabilitySnapshot,
  type NimiTextSlotId,
} from "./nimi-bridge-protocol";

export const NIMI_CONNECTION_REQUIRED_CODE = "NIMI_CONNECTION_REQUIRED";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

export function nimiSlotModelRowId(slotId: NimiAiSlotId): string {
  return `nimi-slot:${slotId}`;
}

/**
 * Seeds credential-free synthetic provider/model/assignment rows for Nimi slots
 * so all upstream SQLite foreign keys (`llm_calls.model_id`,
 * `model_assignment_snapshots.model_id`) and route guards stay valid with zero
 * third-party API keys ever persisted.
 */
export function seedNimiRuntimeModelRows(
  database: NarrativeDatabase,
  slotStatus: NimiSlotAvailabilitySnapshot = EMPTY_SLOT_AVAILABILITY,
  now = new Date().toISOString(),
): void {
  sanitizeDatabaseCredentials(database, { preserveNimiRuntime: true });
  const providers = new SqliteProviderRepository(database);
  const models = new SqliteModelRepository(database);
  const assignments = new SqliteAssignmentRepository(database);

  const existingProvider = providers.get(NIMI_RUNTIME_PROVIDER_ID);
  providers.upsert({
    id: NIMI_RUNTIME_PROVIDER_ID,
    name: "Nimi Runtime",
    wireApi: "openai-chat",
    baseUrl: "nimi://runtime",
    endpoint: null,
    credentialRef: NIMI_RUNTIME_CREDENTIAL_SENTINEL,
    anthropicVersion: null,
    headers: {},
    queryParams: {},
    requestStartTimeoutMs: null,
    streamIdleTimeoutMs: null,
    enabled: true,
    createdAt: existingProvider?.createdAt ?? now,
    updatedAt: now,
  });

  const slots: Array<{ slotId: NimiAiSlotId; taskType: AssignmentRole }> = [
    { slotId: "writing", taskType: "writing" },
    { slotId: "planning", taskType: "planning" },
    { slotId: "review", taskType: "review" },
    { slotId: "embedding", taskType: "embedding" },
  ];

  for (const { slotId, taskType } of slots) {
    const rowId = nimiSlotModelRowId(slotId);
    const existing = models.get(rowId);
    const slotModel = slotStatus.slotModels[slotId];
    models.upsert({
      id: rowId,
      providerId: NIMI_RUNTIME_PROVIDER_ID,
      modelId: slotModel?.modelName || `nimi:${slotId}`,
      taskType,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      sampling: {},
      capabilities:
        taskType === "embedding"
          ? {}
          : {
              streaming: true,
              structuredOutput: true,
              structuredOutputNative: true,
              structuredOutputJsonMode: false,
            },
      metadataSource: "environment",
      metadataVerifiedAt: now,
      enabled: true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  const writingMeta = slotStatus.slotModels.writing;
  const writingPosture = writingMeta
    ? classifyNimiSlotPosture(writingMeta)
    : null;
  const writingExplicitlyUnavailable =
    writingPosture === "unset" || writingPosture === "blocked";
  if (
    slotStatus.writingConfigured ||
    (slotStatus.connected === true && !writingExplicitlyUnavailable)
  ) {
    assignments.set("writing", nimiSlotModelRowId("writing"), now);
  } else {
    assignments.remove("writing");
  }
  if (slotStatus.planningConfigured) {
    assignments.set("planning", nimiSlotModelRowId("planning"), now);
  } else {
    assignments.remove("planning");
  }
  if (slotStatus.reviewConfigured) {
    assignments.set("review", nimiSlotModelRowId("review"), now);
  } else {
    assignments.remove("review");
  }
  if (slotStatus.embeddingConfigured) {
    assignments.set("embedding", nimiSlotModelRowId("embedding"), now);
  } else {
    assignments.remove("embedding");
  }
}

export interface WorkerModelRpcTransport {
  postStreamRequest(input: {
    requestId: string;
    slotId: NimiTextSlotId;
    purpose: string;
    request: ModelRequest;
  }): void;
  postCancel(requestId: string): void;
  postEmbedRequest(input: {
    requestId: string;
    purpose: string;
    inputs: readonly string[];
  }): void;
}

interface PendingStream {
  readonly queue: ModelEvent[];
  done: boolean;
  waiter: (() => void) | null;
  slotMeta?: {
    readonly slotId: NimiTextSlotId;
    readonly revision?: string;
    readonly modelName?: string;
  };
}

interface PendingEmbed {
  resolve: (message: KernelModelEmbedResultMessage) => void;
}

export function nimiSlotForPurpose(
  purpose: string,
  slotStatus: NimiSlotAvailabilitySnapshot,
): { requestedSlot: NimiTextSlotId; effectiveSlot: NimiTextSlotId } {
  const normalized = purpose.toLocaleLowerCase();
  if (normalized.includes("review") || normalized.includes("check")) {
    return {
      requestedSlot: "review",
      effectiveSlot: slotStatus.reviewConfigured ? "review" : "writing",
    };
  }
  if (normalized.includes("plan") || normalized.includes("outline")) {
    return {
      requestedSlot: "planning",
      effectiveSlot: slotStatus.planningConfigured ? "planning" : "writing",
    };
  }
  return {
    requestedSlot: "writing",
    effectiveSlot: "writing",
  };
}

/**
 * Worker-side NarrativeModelClient that delegates all text generation and
 * optional embeddings to the Main Thread's `@nimiplatform/app-shell` + SDK
 * `scope` over typed postMessage RPCs.
 *
 * Guarantees:
 * - Preserves NarraLume role dispatch (`writing`, `planning`, `review`),
 *   `llm_calls` ledger, `model_assignment_snapshots`, and business validation
 *   in `generateStructured`.
 * - NEVER performs silent protocol fallback (`allowedModes: ["native"]`) or
 *   automatic paid repair/retry (`maxRepairAttempts: 0`, `retryable: false`).
 * - Maps `NIMI_CONNECTION_REQUIRED`, revocation, contract failures, and stream
 *   drops to clean non-retryable terminal errors preserving any partial text.
 */
export class NimiWorkerNarrativeModelClient implements NarrativeModelClient {
  private readonly calls: SqliteLlmCallRepository;
  private readonly assignmentSnapshots: SqliteModelAssignmentSnapshotRepository;
  private readonly streams = new Map<string, PendingStream>();
  private readonly embeds = new Map<string, PendingEmbed>();
  private slotStatus: NimiSlotAvailabilitySnapshot;

  constructor(
    private readonly database: NarrativeDatabase,
    private readonly transport: WorkerModelRpcTransport,
    initialSlotStatus: NimiSlotAvailabilitySnapshot = EMPTY_SLOT_AVAILABILITY,
    private readonly observe?: (
      runId: string,
      stepId: string,
      event: ModelEvent,
    ) => void,
  ) {
    this.calls = new SqliteLlmCallRepository(database);
    this.assignmentSnapshots = new SqliteModelAssignmentSnapshotRepository(
      database,
    );
    this.slotStatus = initialSlotStatus;
  }

  updateSlotStatus(next: NimiSlotAvailabilitySnapshot): void {
    this.slotStatus = next;
    seedNimiRuntimeModelRows(this.database, next);
  }

  handleModelEvent(message: KernelModelEventMessage): void {
    const stream = this.streams.get(message.requestId);
    if (!stream) return;
    if (message.slotMeta) {
      stream.slotMeta = message.slotMeta;
    }
    stream.queue.push(message.event);
    const wake = stream.waiter;
    stream.waiter = null;
    wake?.();
  }

  handleModelDone(message: KernelModelDoneMessage): void {
    const stream = this.streams.get(message.requestId);
    if (!stream) return;
    stream.done = true;
    const wake = stream.waiter;
    stream.waiter = null;
    wake?.();
  }

  handleEmbedResult(message: KernelModelEmbedResultMessage): void {
    const pending = this.embeds.get(message.requestId);
    if (!pending) return;
    this.embeds.delete(message.requestId);
    pending.resolve(message);
  }

  abortAllPending(reason = "Nimi session closed"): void {
    for (const [requestId, stream] of this.streams.entries()) {
      stream.queue.push({
        type: "error",
        error: {
          category: "cancelled",
          code: NIMI_CONNECTION_REQUIRED_CODE,
          message: reason,
          retryable: false,
        },
      });
      stream.done = true;
      const wake = stream.waiter;
      stream.waiter = null;
      wake?.();
      this.streams.delete(requestId);
    }
    for (const [requestId, pending] of this.embeds.entries()) {
      this.embeds.delete(requestId);
      pending.resolve({
        type: "nimi:model:embed:result",
        requestId,
        ok: false,
        error: {
          category: "cancelled",
          code: NIMI_CONNECTION_REQUIRED_CODE,
          message: reason,
          retryable: false,
        },
      });
    }
  }

  hasEmbeddingAssignment(): boolean {
    return this.slotStatus.embeddingConfigured;
  }

  effectiveContextWindow(): number {
    return DEFAULT_CONTEXT_WINDOW;
  }

  effectiveOutputLimit(): number {
    return DEFAULT_MAX_OUTPUT_TOKENS;
  }

  contextMaterializationKey(_run: NarrativeRun, purpose: string): string {
    const { requestedSlot, effectiveSlot } = nimiSlotForPurpose(
      purpose,
      this.slotStatus,
    );
    const meta = this.slotStatus.slotModels[effectiveSlot];
    return JSON.stringify({
      carrier: "nimi-runtime",
      requestedSlot,
      effectiveSlot,
      modelName: meta?.modelName ?? `nimi:${effectiveSlot}`,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    });
  }

  async text(
    run: NarrativeRun,
    step: NarrativeRunStep,
    purpose: string,
    request: Omit<ModelRequest, "model">,
    signal: AbortSignal,
  ): Promise<NarrativeTextResult> {
    const { requestedSlot, effectiveSlot } = nimiSlotForPurpose(
      purpose,
      this.slotStatus,
    );
    const slotModel = this.slotStatus.slotModels[effectiveSlot];
    const modelName = slotModel?.modelName || `nimi:${effectiveSlot}`;
    const fullRequest: ModelRequest = { ...request, model: modelName };
    const call = this.beginCall(run, step, purpose, fullRequest, effectiveSlot);
    const adapter = this.createAdapter(effectiveSlot, purpose);
    const gateway = new ModelGateway(adapter);
    try {
      const events = gateway.stream(fullRequest, { signal, stream: true });
      const response = await collectModelEvents(
        this.observed(events, run.id, step.id),
      );
      const durationMs = Date.now() - call.started;
      this.recordSnapshot(run, purpose, requestedSlot, effectiveSlot, modelName);
      this.calls.complete(call.id, {
        ...(response.responseId ? { responseId: response.responseId } : {}),
        finishReason: response.finishReason,
        usage: response.usage,
        durationMs,
        finishedAt: new Date().toISOString(),
        details: {
          nimiSlotId: effectiveSlot,
          physicalAttempts: 1,
        },
      });
      return {
        text: response.text,
        finishReason: response.finishReason,
        usage: toBudgetUsage(response.usage, durationMs, 1),
      };
    } catch (error) {
      const durationMs = Date.now() - call.started;
      const stepError = toNonRetryableNimiStepError(
        error,
        signal.aborted,
        effectiveSlot,
      );
      this.calls.fail(
        call.id,
        {
          code: stepError.code,
          message: stepError.message,
          retryable: false,
          ...(stepError.details ? { details: stepError.details } : {}),
        },
        durationMs,
        new Date().toISOString(),
        signal.aborted || stepError.code === "model.connection_required",
        error instanceof StructuredOutputError ? error.usage : undefined,
        { nimiSlotId: effectiveSlot, physicalAttempts: 1 },
      );
      throw {
        ...stepError,
        usage: toBudgetUsage(
          error instanceof StructuredOutputError
            ? error.usage
            : {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                cachedInputTokens: 0,
                reasoningTokens: 0,
              },
          durationMs,
          1,
        ),
      };
    }
  }

  async structured<T>(
    run: NarrativeRun,
    step: NarrativeRunStep,
    purpose: string,
    request: Omit<ModelRequest, "model" | "responseSchema">,
    contract: JsonSchemaContract,
    validate: StructuredValidator<T>,
    signal: AbortSignal,
  ): Promise<NarrativeStructuredResult<T>> {
    const { requestedSlot, effectiveSlot } = nimiSlotForPurpose(
      purpose,
      this.slotStatus,
    );
    const slotModel = this.slotStatus.slotModels[effectiveSlot];
    const modelName = slotModel?.modelName || `nimi:${effectiveSlot}`;
    const fullRequest: ModelRequest = {
      ...request,
      model: modelName,
      responseSchema: contract,
      structuredMode: "native",
    };
    const call = this.beginCall(run, step, purpose, fullRequest, effectiveSlot);
    const adapter = this.createAdapter(effectiveSlot, purpose);
    const gateway = new ModelGateway(adapter);
    try {
      // Preserve business validation in structured.ts with strictly ONE native
      // Runtime call: zero silent protocol fallback (no json-mode/prompt retry)
      // and zero automatic paid repair calls.
      const result = await generateStructured(gateway, fullRequest, validate, {
        signal,
        stream: true,
        allowedModes: ["native"],
        maxRepairAttempts: 0,
        onAttempt: (event) => {
          this.observe?.(run.id, step.id, {
            type: "structured.attempt",
            attempt: event.attempt,
            mode: event.mode,
            valid: event.valid,
            ...(event.issues.length > 0
              ? { issues: event.issues.slice(0, 10) }
              : {}),
          });
        },
      });
      const durationMs = Date.now() - call.started;
      this.recordSnapshot(run, purpose, requestedSlot, effectiveSlot, modelName);
      this.calls.complete(call.id, {
        ...(result.response.responseId
          ? { responseId: result.response.responseId }
          : {}),
        finishReason: result.response.finishReason,
        usage: result.usage,
        durationMs,
        finishedAt: new Date().toISOString(),
        details: {
          nimiSlotId: effectiveSlot,
          structuredTier: result.mode,
          repairAttempts: 0,
          physicalAttempts: result.attempts,
        },
      });
      return {
        value: result.value,
        usage: toBudgetUsage(result.usage, durationMs, result.attempts),
        mode: result.mode,
        attempts: result.attempts,
      };
    } catch (error) {
      const durationMs = Date.now() - call.started;
      const stepError = toNonRetryableNimiStepError(
        error,
        signal.aborted,
        effectiveSlot,
      );
      this.calls.fail(
        call.id,
        {
          code: stepError.code,
          message: stepError.message,
          retryable: false,
          ...(stepError.details ? { details: stepError.details } : {}),
        },
        durationMs,
        new Date().toISOString(),
        signal.aborted || stepError.code === "model.connection_required",
        error instanceof StructuredOutputError ? error.usage : undefined,
        { nimiSlotId: effectiveSlot, repairAttempts: 0, physicalAttempts: 1 },
      );
      throw {
        ...stepError,
        usage: toBudgetUsage(
          error instanceof StructuredOutputError
            ? error.usage
            : {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                cachedInputTokens: 0,
                reasoningTokens: 0,
              },
          durationMs,
          1,
        ),
      };
    }
  }

  async embed(
    run: NarrativeRun,
    step: NarrativeRunStep,
    purpose: string,
    request: { inputs: readonly string[] },
    signal: AbortSignal,
  ): Promise<NarrativeEmbeddingResult> {
    if (!this.slotStatus.embeddingConfigured) {
      throw <RunStepError>{
        code: "model.embedding_assignment.unavailable",
        message: "Nimi embedding slot is not configured",
        retryable: false,
      };
    }
    if (signal.aborted) {
      throw <RunStepError>{
        code: "model.cancelled",
        message: "Embedding request cancelled",
        retryable: false,
        details: { category: "cancelled" },
      };
    }

    const requestId = randomUuid();
    const started = Date.now();
    const callId = randomUuid();
    const slotModelName =
      this.slotStatus.slotModels.embedding?.modelName || "nimi:embedding";
    this.calls.start({
      id: callId,
      projectId: run.projectId,
      runId: run.id,
      stepId: step.id,
      modelId: nimiSlotModelRowId("embedding"),
      protocol: "openai-chat",
      model: slotModelName,
      purpose: `${purpose}:embedding`,
      requestHash: sha256Hex(
        JSON.stringify({ purpose, count: request.inputs.length }),
      ),
      startedAt: new Date(started).toISOString(),
    });

    const result = await new Promise<KernelModelEmbedResultMessage>(
      (resolve) => {
        const onAbort = () => {
          this.embeds.delete(requestId);
          this.transport.postCancel(requestId);
          resolve({
            type: "nimi:model:embed:result",
            requestId,
            ok: false,
            error: {
              category: "cancelled",
              code: "model.cancelled",
              message: "Embedding request cancelled",
              retryable: false,
            },
          });
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.embeds.set(requestId, {
          resolve: (message) => {
            signal.removeEventListener("abort", onAbort);
            resolve(message);
          },
        });
        this.transport.postEmbedRequest({
          requestId,
          purpose,
          inputs: request.inputs,
        });
      },
    );

    const durationMs = Date.now() - started;
    if (!result.ok) {
      const stepError = toNonRetryableNimiStepError(
        new ModelError(result.error.message, {
          category: result.error.category,
          retryable: false,
          ...(result.error.code ? { code: result.error.code } : {}),
        }),
        signal.aborted,
        "embedding",
      );
      this.calls.fail(
        callId,
        {
          code: stepError.code,
          message: stepError.message,
          retryable: false,
        },
        durationMs,
        new Date().toISOString(),
        signal.aborted || stepError.code === "model.connection_required",
        undefined,
        { nimiSlotId: "embedding" },
      );
      throw stepError;
    }

    this.calls.complete(callId, {
      finishReason: "stop",
      usage: result.usage,
      durationMs,
      finishedAt: new Date().toISOString(),
      details: {
        nimiSlotId: "embedding",
        spaceId: result.spaceId,
      },
    });
    return {
      vectors: result.vectors,
      model: result.spaceId,
      modelId: nimiSlotModelRowId("embedding"),
      usage: toBudgetUsage(result.usage, durationMs, 1),
    };
  }

  private createAdapter(
    slotId: NimiTextSlotId,
    purpose: string,
  ): ModelAdapter {
    return {
      protocol: "openai-chat",
      supportsStructuredMode: (mode) => mode === "native",
      stream: (
        request: ModelRequest,
        options?: StreamOptions,
      ): AsyncIterable<ModelEvent> => {
        const signal = options?.signal;
        const transport = this.transport;
        const streams = this.streams;
        return {
          async *[Symbol.asyncIterator]() {
            if (signal?.aborted) {
              yield {
                type: "error",
                error: {
                  category: "cancelled",
                  code: "model.cancelled",
                  message: "Model call cancelled",
                  retryable: false,
                },
              };
              return;
            }
            const requestId = randomUuid();
            const state: PendingStream = {
              queue: [],
              done: false,
              waiter: null,
            };
            streams.set(requestId, state);

            const onAbort = () => {
              transport.postCancel(requestId);
              state.queue.push({
                type: "error",
                error: {
                  category: "cancelled",
                  code: "model.cancelled",
                  message: "Model call cancelled",
                  retryable: false,
                },
              });
              state.done = true;
              const wake = state.waiter;
              state.waiter = null;
              wake?.();
            };
            signal?.addEventListener("abort", onAbort, { once: true });

            try {
              transport.postStreamRequest({
                requestId,
                slotId,
                purpose,
                request,
              });

              while (true) {
                while (state.queue.length > 0) {
                  const event = state.queue.shift()!;
                  yield event;
                  if (
                    event.type === "response.completed" ||
                    event.type === "error"
                  ) {
                    return;
                  }
                }
                if (state.done) return;
                await new Promise<void>((resolve) => {
                  state.waiter = resolve;
                });
              }
            } finally {
              signal?.removeEventListener("abort", onAbort);
              streams.delete(requestId);
            }
          },
        };
      },
    };
  }

  private async *observed(
    events: AsyncIterable<ModelEvent>,
    runId: string,
    stepId: string,
  ): AsyncGenerator<ModelEvent> {
    for await (const event of events) {
      this.observe?.(runId, stepId, event);
      yield event;
    }
  }

  private beginCall(
    run: NarrativeRun,
    step: NarrativeRunStep,
    purpose: string,
    request: ModelRequest,
    slotId: NimiTextSlotId,
  ): { id: string; started: number } {
    const id = randomUuid();
    const started = Date.now();
    this.calls.start({
      id,
      projectId: run.projectId,
      runId: run.id,
      stepId: step.id,
      modelId: nimiSlotModelRowId(slotId),
      protocol: "openai-chat",
      model: request.model,
      purpose,
      requestHash: sha256Hex(
        JSON.stringify({
          slotId,
          purpose,
          instructions: request.instructions ?? "",
          messages: request.messages,
        }),
      ),
      startedAt: new Date(started).toISOString(),
    });
    return { id, started };
  }

  private recordSnapshot(
    run: NarrativeRun,
    purpose: string,
    requestedSlot: NimiTextSlotId,
    effectiveSlot: NimiTextSlotId,
    modelName: string,
  ): void {
    const now = new Date().toISOString();
    const id = `model-snapshot-${sha256Hex(`${run.id}\0${purpose}`).slice(0, 24)}`;
    this.assignmentSnapshots.upsert({
      id,
      runId: run.id,
      purpose,
      requestedRole: requestedSlot,
      assignmentRole: effectiveSlot,
      modelId: nimiSlotModelRowId(effectiveSlot),
      provider: {
        id: NIMI_RUNTIME_PROVIDER_ID,
        name: "Nimi Runtime",
        wireApi: "openai-chat",
        baseUrl: "nimi://runtime",
        endpoint: null,
        credentialRef: NIMI_RUNTIME_CREDENTIAL_SENTINEL,
        anthropicVersion: null,
        headers: {},
        queryParams: {},
        requestStartTimeoutMs: null,
        streamIdleTimeoutMs: null,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
      model: {
        id: nimiSlotModelRowId(effectiveSlot),
        providerId: NIMI_RUNTIME_PROVIDER_ID,
        modelId: modelName,
        taskType: effectiveSlot,
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        sampling: {},
        capabilities: {
          streaming: true,
          structuredOutput: true,
          structuredOutputNative: true,
        },
        metadataSource: "environment",
        metadataVerifiedAt: now,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
      applied: {
        carrier: "nimi-runtime",
        requestedSlot,
        effectiveSlot,
      },
      createdAt: now,
    });
  }
}

function toBudgetUsage(
  usage: NormalizedUsage,
  wallTimeMs: number,
  calls: number,
): RunBudgetUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    calls,
    costUsd: 0,
    wallTimeMs,
  };
}

/**
 * Normalizes any Nimi model failure into a STRICTLY NON-RETRYABLE RunStepError
 * so HarnessSupervisor never issues silent automatic paid retries after stream
 * drops, contract failures, unknown outcomes, or revocation.
 */
export function toNonRetryableNimiStepError(
  error: unknown,
  aborted: boolean,
  slotId: NimiAiSlotId,
): RunStepError {
  if (aborted) {
    const partialText =
      error instanceof ModelError ? error.partialText : undefined;
    return {
      code: "model.cancelled",
      message: "The model call was cancelled",
      retryable: false,
      details: {
        category: "cancelled",
        slotId,
        ...(partialText ? { partialText } : {}),
      },
    };
  }
  if (error instanceof StructuredOutputError) {
    const outputLimited =
      error.finishReason === "length" ||
      error.finishReason === "context_length";
    return {
      code: outputLimited
        ? "model.structured_output_limit"
        : "model.structured_output",
      message: error.message,
      retryable: false,
      details: {
        slotId,
        attempts: error.attempts,
        ...(error.finishReason ? { finishReason: error.finishReason } : {}),
        validationIssues: error.validationIssues.slice(0, 20),
        ...(error.invalidText
          ? {
              invalidOutputHash: sha256Hex(error.invalidText),
              invalidOutputExcerpt: error.invalidText.slice(0, 2_048),
            }
          : {}),
      },
    };
  }
  if (error instanceof ModelError) {
    if (error.code === NIMI_CONNECTION_REQUIRED_CODE) {
      return {
        code: "model.connection_required",
        message: error.message,
        retryable: false,
        details: {
          category: "cancelled",
          reasonCode: NIMI_CONNECTION_REQUIRED_CODE,
          slotId,
          ...(error.partialText ? { partialText: error.partialText } : {}),
        },
      };
    }
    if (error.category === "cancelled") {
      return {
        code: "model.cancelled",
        message: error.message,
        retryable: false,
        details: {
          category: "cancelled",
          slotId,
          ...(error.partialText ? { partialText: error.partialText } : {}),
        },
      };
    }
    if (
      error.category === "authentication" ||
      error.category === "permission" ||
      error.category === "invalid_request" ||
      error.category === "context_length" ||
      error.category === "content_filter" ||
      error.category === "model_not_found"
    ) {
      return {
        code: `model.${error.category}`,
        message: error.message,
        retryable: false,
        details: {
          category: error.category,
          slotId,
          ...(error.code ? { reasonCode: error.code } : {}),
          ...(error.partialText ? { partialText: error.partialText } : {}),
        },
      };
    }
    // Stream drops, timeouts, network disconnects, and server errors after
    // dispatch have unknown billing outcomes and MUST NOT auto-retry.
    // Avoid bare RETRYABLE_CATEGORIES codes (`model.stream_interrupted`, etc.)
    // because Harness retry classifier treats those bare categories as retryable.
    return {
      code:
        error.category === "stream_interrupted"
          ? "model.nimi_stream_interrupted"
          : "model.nimi_execution_failed",
      message: error.message,
      retryable: false,
      details: {
        slotId,
        originalCategory: error.category,
        ...(error.code ? { reasonCode: error.code } : {}),
        ...(error.partialText ? { partialText: error.partialText } : {}),
      },
    };
  }
  return {
    code: "model.nimi_execution_failed",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
    details: { slotId },
  };
}
