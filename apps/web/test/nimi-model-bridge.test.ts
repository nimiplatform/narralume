import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NimiAppScope, NimiRequireRuntimeResult } from "@nimiplatform/app-shell";
import { createProject } from "@narralume/domain";
import { classifyStepError } from "@narralume/harness";
import type { ModelEvent } from "@narralume/llm";
import {
  SqliteProjectRepository,
  SqliteRunRepository,
} from "@narralume/persistence";
import { NodeNarrativeDatabase } from "@narralume/persistence/node";

import {
  NimiWorkerNarrativeModelClient,
  seedNimiRuntimeModelRows,
  type WorkerModelRpcTransport,
} from "../src/kernel/nimi-model-client";
import {
  classifyNimiSlotPosture,
  type NimiSlotAvailabilitySnapshot,
} from "../src/kernel/nimi-bridge-protocol";
import {
  resolveEffectiveTextSlotId,
  setRequireRuntimeOverride,
} from "../src/nimi/env";
import { NimiMainThreadModelBridge } from "../src/nimi/model-bridge";
import { extractSlotAvailability } from "../src/nimi/session-controller";
import { SqliteAssignmentRepository } from "@narralume/persistence";

function createTestRunAndStep() {
  const now = "2026-12-18T00:00:00.000Z";
  return {
    run: {
      id: "run-bridge-1",
      projectId: "proj-1",
      recipe: "chapter-production",
      recipeVersion: 1,
      mode: "manual" as const,
      targetOutlineNodeId: null,
      status: "running" as const,
      currentStepId: "step-1",
      policy: {},
      budget: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        durationMs: 0,
        attempts: 0,
      },
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: null,
    },
    step: {
      id: "step-1",
      runId: "run-bridge-1",
      kind: "draft.generate" as const,
      ordinal: 0,
      dependsOn: [],
      status: "running" as const,
      attempt: 1,
      inputHash: null,
      outputArtifact: null,
      error: null,
      startedAt: now,
      finishedAt: null,
    },
  };
}

function makeFakeStream(
  gen: () => AsyncGenerator<Record<string, unknown>>,
  onCancel?: () => void,
) {
  const iter = gen();
  return {
    [Symbol.asyncIterator]() {
      return iter;
    },
    async cancel() {
      onCancel?.();
      await iter.return?.(undefined);
    },
  };
}

function setupLoopback(
  slotStatus: NimiSlotAvailabilitySnapshot,
  observe?: (runId: string, stepId: string, event: ModelEvent) => void,
) {
  const db = new NodeNarrativeDatabase();
  db.migrate();
  const now = "2026-12-18T00:00:00.000Z";
  new SqliteProjectRepository(db).insert(
    createProject({ id: "proj-1", title: "桥接测试", now }),
  );
  new SqliteRunRepository(db).create({
    id: "run-bridge-1",
    projectId: "proj-1",
    recipe: "chapter-production",
    recipeVersion: 1,
    mode: "manual",
    targetOutlineNodeId: null,
    policy: {},
    steps: [
      {
        id: "step-1",
        kind: "draft.generate",
        ordinal: 0,
        idempotencyKey: "step-1:key",
        cycle: 0,
        maxAttempts: 2,
      },
    ],
    now,
  });

  seedNimiRuntimeModelRows(db, slotStatus, now);

  const ref: { client?: NimiWorkerNarrativeModelClient } = {};
  const bridge = new NimiMainThreadModelBridge({
    postToWorker: (msg) => {
      if (msg.type === "nimi:model:event") ref.client?.handleModelEvent(msg);
      else if (msg.type === "nimi:model:done") ref.client?.handleModelDone(msg);
      else if (msg.type === "nimi:model:embed:result")
        ref.client?.handleEmbedResult(msg);
    },
  });

  const transport: WorkerModelRpcTransport = {
    postStreamRequest: (input) => {
      bridge.handleStreamRequest({
        type: "nimi:model:stream",
        ...input,
      });
    },
    postCancel: (requestId) => {
      bridge.handleCancel({ type: "nimi:model:cancel", requestId });
    },
    postEmbedRequest: (input) => {
      bridge.handleEmbedRequest({ type: "nimi:model:embed", ...input });
    },
  };

  const client = new NimiWorkerNarrativeModelClient(
    db,
    transport,
    slotStatus,
    observe,
  );
  ref.client = client;
  return { db, bridge, client };
}

function makeMockScope(
  overrides: {
    streamTurn?: ReturnType<typeof vi.fn>;
    scenarioExecute?: ReturnType<typeof vi.fn>;
  } = {},
): NimiAppScope {
  const controller = new AbortController();
  return {
    appId: "narralume.studio",
    viewKey: "acct-1",
    signal: controller.signal,
    client: {
      ai: {
        text: {
          streamTurn: overrides.streamTurn ?? vi.fn(),
        },
        scenario: {
          execute: overrides.scenarioExecute ?? vi.fn(),
        },
      },
    },
  } as unknown as NimiAppScope;
}

describe("Worker <-> Main Nimi model bridge", () => {
  beforeEach(() => {
    setRequireRuntimeOverride(null);
  });

  it("streams text deltas, usage, completion and dispatches planning/review inheritance cleanly", async () => {
    const streamTurn = vi.fn(async (input: { selection?: { slotId?: string } }) =>
      makeFakeStream(async function* () {
        yield { type: "reasoning-summary", text: "构思开篇", traceId: "tr-1" };
        yield {
          type: "delta",
          text: `[${input.selection?.slotId ?? "unknown"}]`,
          traceId: "tr-1",
        };
        yield { type: "delta", text: "夜色渐沉。", traceId: "tr-1" };
        yield {
          type: "completed",
          finishReason: "stop",
          traceId: "tr-1",
          usage: { promptTokens: 120, completionTokens: 42, totalTokens: 162 },
        };
      }),
    );
    const scope = makeMockScope({ streamTurn });
    const guardCalls: unknown[] = [];
    setRequireRuntimeOverride(async (opts): Promise<NimiRequireRuntimeResult> => {
      guardCalls.push(opts);
      return {
        ok: true,
        scope,
      };
    });

    const observed: ModelEvent[] = [];
    const { db, client } = setupLoopback(
      {
        connected: true,
        writingConfigured: true,
        planningConfigured: false,
        reviewConfigured: true,
        embeddingConfigured: false,
        slotModels: {
          writing: {
            modelName: "gpt-writing",
            source: "cloud",
            posture: "cloud-configured",
          },
          review: {
            modelName: "claude-review",
            source: "cloud",
            posture: "cloud-configured",
          },
        },
      },
      (_runId, _stepId, ev) => observed.push(ev),
    );
    const { run, step } = createTestRunAndStep();

    // Planning is unset -> inherits writing
    const planRes = await client.text(
      run,
      step,
      "scene.plan",
      { messages: [{ role: "user", content: "列出场景提纲" }] },
      new AbortController().signal,
    );
    expect(planRes.text).toBe("[writing]夜色渐沉。");
    expect(planRes.usage.inputTokens).toBe(120);
    expect(planRes.usage.outputTokens).toBe(42);
    expect(observed.some((e) => e.type === "text.delta")).toBe(true);

    // Review is explicitly configured -> routes to review slot
    const reviewRes = await client.text(
      run,
      step,
      "semantic.review",
      { messages: [{ role: "user", content: "审阅章节" }] },
      new AbortController().signal,
    );
    expect(reviewRes.text).toBe("[review]夜色渐沉。");
    expect(guardCalls).toHaveLength(2);
    db.close();
  });

  it("maps NIMI_CONNECTION_REQUIRED to clean non-retryable cancellation without retries", async () => {
    setRequireRuntimeOverride(async (): Promise<NimiRequireRuntimeResult> => ({
      ok: false,
      reasonCode: "NIMI_CONNECTION_REQUIRED",
      reason: "signed-out",
      prompted: true,
    }));

    const { db, client } = setupLoopback({
      connected: false,
      writingConfigured: false,
      planningConfigured: false,
      reviewConfigured: false,
      embeddingConfigured: false,
      slotModels: {},
    });
    const { run, step } = createTestRunAndStep();

    let caught: unknown = null;
    try {
      await client.text(
        run,
        step,
        "draft.generate",
        { messages: [{ role: "user", content: "写第一章" }] },
        new AbortController().signal,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeTruthy();
    const err = caught as {
      code: string;
      message: string;
      retryable: boolean;
      details?: { category?: string };
    };
    expect(err.code).toBe("model.connection_required");
    expect(err.retryable).toBe(false);
    expect(err.details?.category).toBe("cancelled");
    expect(classifyStepError(err).kind).toBe("cancelled");
    db.close();
  });

  it("never auto-retries on mid-stream drop and preserves partial text + non-retryable Harness classification", async () => {
    const streamTurn = vi.fn(async () =>
      makeFakeStream(async function* () {
        yield { type: "delta", text: "已经写到一半的正文内容", traceId: "tr-2" };
        throw new Error("tunnel socket reset mid-stream");
      }),
    );
    const scope = makeMockScope({ streamTurn });
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope,
    }));

    const deltas: string[] = [];
    const { db, client } = setupLoopback(
      {
        connected: true,
        writingConfigured: true,
        planningConfigured: false,
        reviewConfigured: false,
        embeddingConfigured: false,
        slotModels: {},
      },
      (_runId, _stepId, ev) => {
        if (ev.type === "text.delta") deltas.push(ev.text);
      },
    );
    const { run, step } = createTestRunAndStep();

    let caught: unknown = null;
    try {
      await client.text(
        run,
        step,
        "draft.generate",
        { messages: [{ role: "user", content: "继续写" }] },
        new AbortController().signal,
      );
    } catch (error) {
      caught = error;
    }

    expect(deltas.join("")).toBe("已经写到一半的正文内容");
    expect(streamTurn).toHaveBeenCalledTimes(1);
    const err = caught as { code: string; message: string; retryable: boolean };
    expect(err.retryable).toBe(false);
    // CRITICAL: Harness retry classifier must NEVER classify Nimi stream drops as retryable!
    expect(classifyStepError(err).kind).not.toBe("retryable");
    db.close();
  });

  it("preserves structured.ts business validation with strictly ONE native call (zero protocol fallback or paid repair retry)", async () => {
    const streamTurn = vi.fn(async () =>
      makeFakeStream(async function* () {
        yield { type: "delta", text: '{"title": ""}', traceId: "tr-3" };
        yield {
          type: "completed",
          finishReason: "stop",
          traceId: "tr-3",
          usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
        };
      }),
    );
    const scope = makeMockScope({ streamTurn });
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope,
    }));

    const { db, client } = setupLoopback({
      connected: true,
      writingConfigured: true,
      planningConfigured: false,
      reviewConfigured: false,
      embeddingConfigured: false,
      slotModels: {},
    });
    const { run, step } = createTestRunAndStep();

    await expect(
      client.structured(
        run,
        step,
        "scene.plan",
        { messages: [{ role: "user", content: "输出结构化场景" }] },
        {
          name: "ScenePlan",
          schema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
        },
        (raw) => {
          const obj = raw as { title?: string };
          if (!obj.title || obj.title.trim().length === 0) {
            return { ok: false, issues: ["title must be non-empty"] };
          }
          return { ok: true, value: { title: obj.title } };
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: "model.structured_output",
      retryable: false,
    });

    // Strictly ONE call: zero json-mode/prompt fallback and zero repair retry!
    expect(streamTurn).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("propagates explicit cancellation to main-thread Runtime stream.cancel()", async () => {
    let observedCancel = false;
    let releaseWait!: () => void;
    const streamTurn = vi.fn(async () =>
      makeFakeStream(
        async function* () {
          yield { type: "delta", text: "开头...", traceId: "tr-4" };
          await new Promise<void>((resolve) => {
            releaseWait = resolve;
          });
        },
        () => {
          observedCancel = true;
          releaseWait?.();
        },
      ),
    );
    const scope = makeMockScope({ streamTurn });
    setRequireRuntimeOverride(async () => ({
      ok: true,
      scope,
    }));

    const controller = new AbortController();
    const { db, client } = setupLoopback(
      {
        connected: true,
        writingConfigured: true,
        planningConfigured: false,
        reviewConfigured: false,
        embeddingConfigured: false,
        slotModels: {},
      },
      (_runId, _stepId, ev) => {
        if (ev.type === "text.delta") controller.abort();
      },
    );
    const { run, step } = createTestRunAndStep();

    await expect(
      client.text(
        run,
        step,
        "draft.generate",
        { messages: [{ role: "user", content: "写一章" }] },
        controller.signal,
      ),
    ).rejects.toMatchObject({
      code: "model.cancelled",
      retryable: false,
    });
    expect(observedCancel).toBe(true);
    db.close();
  });

  it("handles optional embedding: silent FTS/entity degradation when unset, text.embed with spaceId when configured", async () => {
    const guardSpy = vi.fn();
    setRequireRuntimeOverride(guardSpy);

    const { db: dbUnset, client: unsetClient } = setupLoopback({
      connected: false,
      writingConfigured: false,
      planningConfigured: false,
      reviewConfigured: false,
      embeddingConfigured: false,
      slotModels: {},
    });
    const { run, step } = createTestRunAndStep();
    expect(unsetClient.hasEmbeddingAssignment()).toBe(false);
    await expect(
      unsetClient.embed(
        run,
        step,
        "retrieval.index",
        { inputs: ["主角雨夜初遇"] },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: "model.embedding_assignment.unavailable",
      retryable: false,
    });
    // NEVER prompts Nimi Center when optional embedding slot is unset!
    expect(guardSpy).not.toHaveBeenCalled();
    dbUnset.close();

    // Now test configured embedding slot
    const scenarioExecute = vi.fn(async () => ({
      output: {
        type: "text-embed",
        vectors: [[0.1, 0.2, 0.3]],
        spaceId: "nimi:embedding:text-embedding-3-small:3",
        usage: { promptTokens: 8, completionTokens: 0, totalTokens: 8 },
      },
    }));
    const scope = makeMockScope({ scenarioExecute });
    let embedGuardOpts: unknown = null;
    setRequireRuntimeOverride(async (opts) => {
      embedGuardOpts = opts;
      return { ok: true, scope };
    });

    const { db: dbSet, client: setClient } = setupLoopback({
      connected: true,
      writingConfigured: true,
      planningConfigured: false,
      reviewConfigured: false,
      embeddingConfigured: true,
      slotModels: {
        embedding: {
          modelName: "text-embedding-3-small",
          source: "cloud",
          posture: "cloud-configured",
        },
      },
    });
    expect(setClient.hasEmbeddingAssignment()).toBe(true);
    const embedRes = await setClient.embed(
      run,
      step,
      "retrieval.index",
      { inputs: ["主角雨夜初遇"] },
      new AbortController().signal,
    );
    expect(embedRes.vectors).toEqual([[0.1, 0.2, 0.3]]);
    expect(embedRes.model).toBe("nimi:embedding:text-embedding-3-small:3");
    expect(embedGuardOpts).toMatchObject({
      slotId: "embedding",
      silent: true,
    });
    dbSet.close();
  });

  it("classifies app-shell 0.28 slot postures and isNimiSlotReady accurately (not-configured, ready, retained ready=false, local-unavailable)", () => {
    expect(classifyNimiSlotPosture(null)).toBe("unset");
    expect(
      classifyNimiSlotPosture({ source: "unset", posture: "not-configured", ready: false }),
    ).toBe("unset");
    expect(
      classifyNimiSlotPosture({ source: "local", posture: "local-configured", ready: true }),
    ).toBe("ready");
    expect(
      classifyNimiSlotPosture({ source: "cloud", posture: "cloud-configured", ready: true }),
    ).toBe("ready");
    expect(
      classifyNimiSlotPosture({
        source: "external",
        posture: "external-configured",
        ready: true,
      }),
    ).toBe("ready");
    // 0.27 retained transient disconnect: posture remains configured, but ready is false!
    expect(
      classifyNimiSlotPosture({
        source: "local",
        posture: "local-configured",
        ready: false,
      }),
    ).toBe("blocked");
    expect(
      classifyNimiSlotPosture({
        source: "local",
        posture: "local-unavailable",
        ready: false,
      }),
    ).toBe("blocked");
    expect(
      classifyNimiSlotPosture({
        source: "cloud",
        posture: "cloud-unavailable",
        ready: false,
      }),
    ).toBe("blocked");

    const scope = { viewKey: "connection-1", signal: new AbortController().signal };
    const fakeShell = {
      scope,
      snapshot: { view: { viewKey: "web-1-1", scope }, revoked: false },
      getSlotState: (slotId: string) => {
        if (slotId === "writing") {
          return {
            slotId: "writing",
            capabilityContract: "text.generate",
            label: "Writing",
            modelName: "llama-local",
            source: "local",
            posture: "local-configured",
            ready: true,
          };
        }
        if (slotId === "planning") {
          return {
            slotId: "planning",
            capabilityContract: "text.generate",
            label: "Planning",
            modelName: "",
            source: "unset",
            posture: "not-configured",
            ready: false,
          };
        }
        if (slotId === "review") {
          return {
            slotId: "review",
            capabilityContract: "text.generate",
            label: "Review",
            modelName: "broken-local",
            source: "local",
            posture: "local-configured",
            ready: false,
          };
        }
        if (slotId === "embedding") {
          return {
            slotId: "embedding",
            capabilityContract: "text.embed",
            label: "Embedding",
            modelName: "broken-embed",
            source: "local",
            posture: "local-unavailable",
            ready: false,
          };
        }
        return null;
      },
    };

    const availability = extractSlotAvailability(fakeShell as never);
    expect(availability.connected).toBe(true);
    expect(availability.writingConfigured).toBe(true);
    expect(availability.planningConfigured).toBe(false);
    expect(availability.reviewConfigured).toBe(false);
    expect(availability.embeddingConfigured).toBe(false);

    // Unset planning inherits writing; blocked review preserves slotId so Nimi Center highlights it!
    expect(resolveEffectiveTextSlotId(fakeShell as never, "planning")).toBe(
      "writing",
    );
    expect(resolveEffectiveTextSlotId(fakeShell as never, "review")).toBe(
      "review",
    );

    // seedNimiRuntimeModelRows suppresses writing assignment when posture is local-unavailable
    const db = new NodeNarrativeDatabase();
    db.migrate();
    const assignments = new SqliteAssignmentRepository(db);
    seedNimiRuntimeModelRows(db, {
      connected: true,
      writingConfigured: false,
      planningConfigured: false,
      reviewConfigured: false,
      embeddingConfigured: false,
      slotModels: {
        writing: {
          modelName: "broken-local",
          source: "local",
          posture: "local-unavailable",
        },
      },
    });
    expect(assignments.resolve("writing")).toBeNull();

    seedNimiRuntimeModelRows(db, availability);
    expect(assignments.resolve("writing")?.model.id).toBe("nimi-slot:writing");
    expect(assignments.resolve("embedding")).toBeNull();
    db.close();
  });
});
