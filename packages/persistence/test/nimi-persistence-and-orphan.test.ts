import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDocument, createProject } from "@narralume/domain";
import { afterEach, describe, expect, it } from "vitest";

import { NodeNarrativeDatabase } from "../src/node.js";
import {
  assertNoPersistedCredentials,
  countUnscrubbedCredentialRows,
  NIMI_RUNTIME_CREDENTIAL_SENTINEL,
  NIMI_RUNTIME_PROVIDER_ID,
  sanitizeDatabaseCredentials,
  SqliteAutomationRepository,
  SqliteCreativeRepository,
  SqliteDocumentRepository,
  SqliteLlmCallRepository,
  SqliteModelRepository,
  SqliteProjectRepository,
  SqliteProviderRepository,
  SqliteReviewRepository,
  SqliteRunRepository,
  SqliteRunStreamRepository,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "narralume-nimi-persist-"));
  tempDirs.push(dir);
  return dir;
}

function makeStep(id: string, kind: string, ordinal = 0) {
  return {
    id,
    kind: kind as "draft.generate" | "semantic.review" | "edit.transform",
    ordinal,
    idempotencyKey: `${id}:key`,
    cycle: 0,
    maxAttempts: 2,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Nimi persistence: orphan-run interruption, credential scrubbing & WAL checkpoint", () => {
  it("marks all in-flight runs, steps, calls, streams, queued runs, and autopilot sessions interrupted/paused on startup with zero auto-requeue", () => {
    const db = new NodeNarrativeDatabase();
    db.migrate();
    const now = "2026-12-18T00:00:00.000Z";
    const restartAt = "2026-12-18T00:05:00.000Z";

    const projects = new SqliteProjectRepository(db);
    projects.insert(
      createProject({
        id: "proj-1",
        title: "孤儿任务验证",
        language: "zh-CN",
        phase: "writing",
        now,
      }),
    );

    const providers = new SqliteProviderRepository(db);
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
      createdAt: now,
      updatedAt: now,
    });
    const models = new SqliteModelRepository(db);
    models.upsert({
      id: "nimi-slot:writing",
      providerId: NIMI_RUNTIME_PROVIDER_ID,
      modelId: "nimi:writing",
      taskType: "writing",
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      sampling: {},
      capabilities: { streaming: true, structuredOutput: true },
      metadataSource: "environment",
      metadataVerifiedAt: now,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });

    const runs = new SqliteRunRepository(db);
    const runningSnapshot = runs.create({
      id: "run-in-flight",
      projectId: "proj-1",
      recipe: "chapter-production",
      recipeVersion: 1,
      mode: "manual",
      targetOutlineNodeId: null,
      policy: {},
      steps: [makeStep("step-draft", "draft.generate")],
      now,
    });
    const claimed = runs.leaseNext("worker-before-reload", now, 60_000);
    expect(claimed?.runId).toBe(runningSnapshot.run.id);
    runs.startStep("run-in-flight", "step-draft", now);

    const calls = new SqliteLlmCallRepository(db);
    calls.start({
      id: "call-in-flight",
      projectId: "proj-1",
      runId: "run-in-flight",
      stepId: "step-draft",
      modelId: "nimi-slot:writing",
      protocol: "openai-chat",
      model: "nimi:writing",
      purpose: "draft.generate",
      requestHash: "req-hash-1",
      startedAt: now,
    });

    const streams = new SqliteRunStreamRepository(db);
    streams.appendText(
      "run-in-flight",
      "step-draft",
      "窗外雨声渐急，桌上的灯火微微晃动。",
      now,
    );

    // Also create a queued run and an active autopilot session
    runs.create({
      id: "run-queued",
      projectId: "proj-1",
      recipe: "document-review",
      recipeVersion: 1,
      mode: "manual",
      targetOutlineNodeId: null,
      policy: {},
      steps: [makeStep("step-review", "semantic.review")],
      now,
    });

    const autopilot = new SqliteAutomationRepository(db);
    autopilot.createSession({
      id: "auto-1",
      projectId: "proj-1",
      mode: "autopilot",
      targetChapters: 3,
      windowSize: 2,
      maxRevisionCycles: 1,
      chapterPolicy: {},
      now,
    });
    db.raw
      .prepare("UPDATE autopilot_sessions SET status = 'running' WHERE id = ?")
      .run("auto-1");

    // Simulate browser worker restart
    const summary = runs.interruptOrphanedRuns(restartAt);
    const interruptedCalls = calls.interruptOrphaned(restartAt);
    const interruptedStreams = streams.interruptOrphaned(restartAt);

    expect(summary).toEqual({
      interruptedRuns: 1,
      interruptedSteps: 1,
      pausedQueuedRuns: 1,
      pausedAutopilotSessions: 1,
    });
    expect(interruptedCalls).toBe(1);
    expect(interruptedStreams).toBe(1);

    const recovered = runs.getSnapshot("run-in-flight");
    expect(recovered.run.status).toBe("failed_recoverable");
    expect(recovered.steps[0]?.status).toBe("failed");
    expect(recovered.steps[0]?.error?.code).toBe("run.browser_interrupted");
    expect(recovered.steps[0]?.error?.retryable).toBe(false);
    expect(recovered.steps[0]?.error?.details?.category).toBe("cancelled");

    const queuedRecovered = runs.getRun("run-queued");
    expect(queuedRecovered?.status).toBe("paused");
    expect(autopilot.getSession("auto-1")?.status).toBe("paused");

    const callRow = calls.listForRun("run-in-flight")[0];
    expect(callRow?.status).toBe("interrupted");

    const streamRow = streams.listForRun("run-in-flight")[0];
    expect(streamRow?.status).toBe("interrupted");
    expect(streamRow?.content).toBe("窗外雨声渐急，桌上的灯火微微晃动。");

    // CRITICAL: Harness must NEVER auto-claim or re-enqueue any external billed run after restart
    const nextJob = runs.leaseNext("worker-after-reload", restartAt, 60_000);
    expect(nextJob).toBeNull();
    db.close();
  });

  it("scrubs all third-party provider credentials before snapshot export while keeping FK-referenced rows safe", () => {
    const db = new NodeNarrativeDatabase();
    db.migrate();
    const now = "2026-12-18T00:00:00.000Z";
    const providers = new SqliteProviderRepository(db);
    const models = new SqliteModelRepository(db);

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
      createdAt: now,
      updatedAt: now,
    });
    providers.upsert({
      id: "openai-unreferenced",
      name: "OpenAI",
      wireApi: "openai-chat",
      baseUrl: "https://api.openai.com/v1",
      endpoint: null,
      credentialRef: "sk-live-unreferenced-secret",
      anthropicVersion: null,
      headers: { Authorization: "Bearer secret" },
      queryParams: { key: "secret" },
      requestStartTimeoutMs: null,
      streamIdleTimeoutMs: null,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    providers.upsert({
      id: "anthropic-referenced",
      name: "Anthropic",
      wireApi: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      endpoint: null,
      credentialRef: "sk-ant-referenced-secret",
      anthropicVersion: "2023-06-01",
      headers: { "x-api-key": "secret" },
      queryParams: {},
      requestStartTimeoutMs: null,
      streamIdleTimeoutMs: null,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    models.upsert({
      id: "model-anthropic-1",
      providerId: "anthropic-referenced",
      modelId: "claude-sonnet",
      taskType: "writing",
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      sampling: {},
      capabilities: {},
      metadataSource: "manual",
      metadataVerifiedAt: null,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });

    const projects = new SqliteProjectRepository(db);
    projects.insert(createProject({ id: "proj-cred", title: "凭据清理", now }));
    const runs = new SqliteRunRepository(db);
    runs.create({
      id: "run-cred",
      projectId: "proj-cred",
      recipe: "chapter-production",
      recipeVersion: 1,
      mode: "manual",
      targetOutlineNodeId: null,
      policy: {},
      steps: [makeStep("step-cred", "draft.generate")],
      now,
    });
    const calls = new SqliteLlmCallRepository(db);
    calls.start({
      id: "call-cred",
      projectId: "proj-cred",
      runId: "run-cred",
      stepId: "step-cred",
      modelId: "model-anthropic-1",
      protocol: "anthropic-messages",
      model: "claude-sonnet",
      purpose: "draft.generate",
      requestHash: "cred-hash",
      startedAt: now,
    });

    expect(countUnscrubbedCredentialRows(db)).toBe(2);

    const scrubbed = sanitizeDatabaseCredentials(db, {
      preserveNimiRuntime: true,
    });
    expect(scrubbed.deletedProviders).toBe(1);
    expect(scrubbed.scrubbedProviders).toBe(1);
    expect(countUnscrubbedCredentialRows(db)).toBe(0);
    expect(() => assertNoPersistedCredentials(db)).not.toThrow();

    expect(providers.get("openai-unreferenced")).toBeNull();
    const refProvider = providers.get("anthropic-referenced");
    expect(refProvider).not.toBeNull();
    expect(refProvider?.enabled).toBe(false);
    expect(refProvider?.credentialRef).toBe("");
    expect(refProvider?.headers).toEqual({});

    const nimiProvider = providers.get(NIMI_RUNTIME_PROVIDER_ID);
    expect(nimiProvider?.credentialRef).toBe(NIMI_RUNTIME_CREDENTIAL_SENTINEL);
    db.close();
  });

  it("flushes WAL via PRAGMA wal_checkpoint(TRUNCATE) and recovers un-adopted suggestions, annotations, history, and interrupted run markers across reload", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "working.sqlite");
    const clonedPath = join(dir, "reloaded.sqlite");
    const now = "2026-12-18T00:00:00.000Z";

    const db = new NodeNarrativeDatabase(dbPath);
    let reloaded: NodeNarrativeDatabase | null = null;
    try {
      db.migrate();

      const projects = new SqliteProjectRepository(db);
      projects.insert(
        createProject({
          id: "proj-reload",
          title: "长篇重载恢复测试",
          premise: "验证 WAL 检查点后完整恢复",
          language: "zh-CN",
          phase: "writing",
          now,
        }),
      );

      const docs = new SqliteDocumentRepository(db);
      docs.insert(
        createDocument({
          id: "doc-1",
          projectId: "proj-reload",
          kind: "chapter",
          title: "第一章 雨夜",
          now,
        }),
      );
      const v1 = docs.appendVersion("proj-reload", "doc-1", {
        id: "ver-1",
        content: "第一版正文内容。",
        source: "manual",
        now,
      });
      const v2 = docs.appendVersion("proj-reload", "doc-1", {
        id: "ver-2",
        content: "第二版正文内容，含批注与未采纳建议。",
        source: "manual",
        now: "2026-12-18T00:01:00.000Z",
      });

      docs.upsertDraft("proj-reload", "doc-1", {
        baseVersionId: v2.id,
        content: "第二版未提交草稿。",
        now: "2026-12-18T00:02:00.000Z",
      });

      const creative = new SqliteCreativeRepository(db);
      creative.insertComment(
        {
          id: "comment-1",
          projectId: "proj-reload",
          documentId: "doc-1",
          versionId: v2.id,
          startOffset: 0,
          endOffset: 4,
          quote: "第二版正",
          body: "保留此处的节奏感",
          status: "open",
          createdAt: now,
          updatedAt: now,
        },
        v2.content,
      );

      const runs = new SqliteRunRepository(db);
      runs.create({
        id: "run-edit",
        projectId: "proj-reload",
        recipe: "selection-edit",
        recipeVersion: 1,
        mode: "manual",
        targetOutlineNodeId: null,
        policy: {},
        steps: [makeStep("step-edit", "edit.transform")],
        now,
      });
      runs.leaseNext("w1", now, 60_000);
      runs.startStep("run-edit", "step-edit", now);

      const streams = new SqliteRunStreamRepository(db);
      streams.appendText("run-edit", "step-edit", "未完成流式残片内容", now);

      creative.insertEditProposal({
        id: "edit-prop-1",
        projectId: "proj-reload",
        documentId: "doc-1",
        baseVersionId: v2.id,
        runId: "run-edit",
        instruction: "强化环境描写",
        selectionStart: 0,
        selectionEnd: 5,
        originalText: "第二版正文",
        replacementText: "暴雨倾盆下的第二版正文",
        proposedContent: "暴雨倾盆下的第二版正文内容，含批注与未采纳建议。",
        diff: { kind: "replace" },
        status: "proposed",
        acceptedVersionId: null,
        createdAt: now,
        decidedAt: null,
      });

      const reviews = new SqliteReviewRepository(db);
      reviews.insertRevisionProposal({
        id: "rev-prop-1",
        projectId: "proj-reload",
        runId: "run-edit",
        stepId: "step-edit",
        baseDocumentVersionId: v2.id,
        revisedContent: "整章审校修订建议全文。",
        diff: { summary: "补全铺垫" },
        addressedIssueIds: [],
        status: "proposed",
        createdAt: now,
      });

      reviews.insertCanonChangeSet({
        id: "canon-cs-1",
        projectId: "proj-reload",
        runId: "run-edit",
        stepId: "step-edit",
        changes: { summary: "新增雨夜线索候选" },
        status: "candidate",
        createdAt: now,
      });

      // Mark orphan interrupted & WAL checkpoint TRUNCATE before copying raw bytes
      runs.interruptOrphanedRuns("2026-12-18T00:03:00.000Z");
      streams.interruptOrphaned("2026-12-18T00:03:00.000Z");
      const checkpoint = db.raw
        .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
        .get() as { busy: number; log: number; checkpointed: number };
      expect(checkpoint.busy).toBe(0);

      // Copy ONLY the main `.sqlite` file bytes (simulating OPFS export -> Runtime assets -> fresh OPFS hydrate)
      const exportedBytes = readFileSync(dbPath);
      db.close();
      writeFileSync(clonedPath, exportedBytes);

      // Reopen copied DB bytes as a fresh session
      reloaded = new NodeNarrativeDatabase(clonedPath);
      reloaded.migrate();
      const rDocs = new SqliteDocumentRepository(reloaded);
      const rCreative = new SqliteCreativeRepository(reloaded);
      const rReviews = new SqliteReviewRepository(reloaded);
      const rRuns = new SqliteRunRepository(reloaded);
      const rStreams = new SqliteRunStreamRepository(reloaded);

      expect(rDocs.listVersions("proj-reload", "doc-1").map((v) => v.id)).toEqual([
        v2.id,
        v1.id,
      ]);
      expect(rDocs.getDraft("proj-reload", "doc-1")?.content).toBe(
        "第二版未提交草稿。",
      );
      expect(rCreative.listComments("doc-1")).toHaveLength(1);
      expect(rCreative.listComments("doc-1")[0]?.body).toBe("保留此处的节奏感");
      expect(rCreative.listEditProposals("doc-1")[0]?.status).toBe("proposed");
      expect(rReviews.listRevisionProposals("proj-reload")[0]?.status).toBe(
        "proposed",
      );
      expect(rReviews.listCanonChangeSets("proj-reload")[0]?.status).toBe(
        "candidate",
      );
      expect(rRuns.getRun("run-edit")?.status).toBe("failed_recoverable");
      expect(rStreams.listForRun("run-edit")[0]?.status).toBe("interrupted");
      expect(rStreams.listForRun("run-edit")[0]?.content).toBe(
        "未完成流式残片内容",
      );
      expect(
        rRuns.leaseNext("after-reload", "2026-12-18T00:04:00.000Z", 60_000),
      ).toBeNull();
    } finally {
      try {
        db.close();
      } catch {
        // already closed before copy
      }
      reloaded?.close();
    }
  });
});
