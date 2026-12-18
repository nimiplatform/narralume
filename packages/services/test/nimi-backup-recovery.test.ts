import { createDocument, createProject } from "@narralume/domain";
import { describe, expect, it } from "vitest";
import {
  SqliteCreativeRepository,
  SqliteDocumentRepository,
  SqliteProjectRepository,
  SqliteReviewRepository,
  SqliteRunRepository,
  SqliteRunStreamRepository,
} from "@narralume/persistence";
import { NodeNarrativeDatabase } from "@narralume/persistence/node";

import { DeliveryService } from "../src/delivery-service.js";

describe("Nimi DeliveryService backup & restore recovery", () => {
  it("preserves un-adopted suggestions, annotations, version history, drafts, and interrupted run markers without re-enqueueing runs", () => {
    const db = new NodeNarrativeDatabase();
    db.migrate();
    const now = "2026-12-18T00:00:00.000Z";

    const projects = new SqliteProjectRepository(db);
    projects.insert(
      createProject({
        id: "proj-orig",
        title: "完整恢复校验作品",
        subtitle: "第一卷",
        premise: "覆盖审稿提案、选区改写、批注与中断记录",
        language: "zh-CN",
        phase: "writing",
        now,
      }),
    );

    const docs = new SqliteDocumentRepository(db);
    docs.insert(
      createDocument({
        id: "doc-1",
        projectId: "proj-orig",
        kind: "chapter",
        title: "第一章 孤灯",
        now,
      }),
    );
    const v1 = docs.appendVersion("proj-orig", "doc-1", {
      id: "v-1",
      content: "初稿第一版正文。",
      source: "manual",
      now,
    });
    const v2 = docs.appendVersion("proj-orig", "doc-1", {
      id: "v-2",
      content: "修订第二版正文，等待审稿提案与批注恢复。",
      source: "manual",
      now: "2026-12-18T00:01:00.000Z",
    });

    docs.upsertDraft("proj-orig", "doc-1", {
      baseVersionId: v2.id,
      content: "尚未提交的本地草稿",
      now: "2026-12-18T00:02:00.000Z",
    });

    const creative = new SqliteCreativeRepository(db);
    creative.insertComment(
      {
        id: "comment-1",
        projectId: "proj-orig",
        documentId: "doc-1",
        versionId: v2.id,
        startOffset: 0,
        endOffset: 5,
        quote: "修订第二版",
        body: "这段对话节奏很准，保留。",
        status: "open",
        createdAt: now,
        updatedAt: now,
      },
      v2.content,
    );

    const runs = new SqliteRunRepository(db);
    runs.create({
      id: "run-1",
      projectId: "proj-orig",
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
    runs.leaseNext("w1", now, 60_000);
    runs.startStep("run-1", "step-1", now);

    const streams = new SqliteRunStreamRepository(db);
    streams.appendText("run-1", "step-1", "中断前已经生成的半章内容……", now);
    runs.interruptOrphanedRuns("2026-12-18T00:03:00.000Z");
    streams.interruptOrphaned("2026-12-18T00:03:00.000Z");

    creative.insertEditProposal({
      id: "edit-1",
      projectId: "proj-orig",
      documentId: "doc-1",
      baseVersionId: v2.id,
      runId: "run-1",
      instruction: "精炼动词",
      selectionStart: 0,
      selectionEnd: 5,
      originalText: "修订第二版",
      replacementText: "打磨后的第二版",
      proposedContent: "打磨后的第二版正文，等待审稿提案与批注恢复。",
      diff: { kind: "replace" },
      status: "proposed",
      acceptedVersionId: null,
      createdAt: now,
      decidedAt: null,
    });

    const reviews = new SqliteReviewRepository(db);
    reviews.insertRevisionProposal({
      id: "rev-1",
      projectId: "proj-orig",
      runId: "run-1",
      stepId: "step-1",
      baseDocumentVersionId: v2.id,
      revisedContent: "AI 审校建议全文内容。",
      diff: { note: "补充伏笔" },
      addressedIssueIds: [],
      status: "proposed",
      createdAt: now,
    });

    reviews.insertCanonChangeSet({
      id: "canon-1",
      projectId: "proj-orig",
      runId: "run-1",
      stepId: "step-1",
      changes: { summary: "新增角色状态变更候选" },
      status: "candidate",
      createdAt: now,
    });

    const delivery = new DeliveryService(db);
    const backup = delivery.createBackup(
      "proj-orig",
      "recovery-snapshot",
      "2026-12-18T00:05:00.000Z",
    );
    const restored = delivery.restoreBackup(
      backup.id,
      undefined,
      "2026-12-18T00:06:00.000Z",
    );
    const restoredProjectId = restored.projectId;
    expect(restoredProjectId).not.toBe("proj-orig");

    const restoredDocs = docs.list(restoredProjectId);
    expect(restoredDocs).toHaveLength(1);
    const restoredDoc = restoredDocs[0]!;
    const restoredVersions = docs.listVersions(restoredProjectId, restoredDoc.id);
    expect(restoredVersions).toHaveLength(2);
    expect(restoredVersions.map((v) => v.content)).toEqual([
      v2.content,
      v1.content,
    ]);
    expect(docs.getDraft(restoredProjectId, restoredDoc.id)?.content).toBe(
      "尚未提交的本地草稿",
    );

    const restoredComments = creative.listComments(restoredDoc.id);
    expect(restoredComments).toHaveLength(1);
    expect(restoredComments[0]?.body).toBe("这段对话节奏很准，保留。");

    const restoredEdits = creative.listEditProposals(restoredDoc.id);
    expect(restoredEdits).toHaveLength(1);
    expect(restoredEdits[0]?.status).toBe("proposed");
    expect(restoredEdits[0]?.replacementText).toBe("打磨后的第二版");

    const restoredRevisions = reviews.listRevisionProposals(restoredProjectId);
    expect(restoredRevisions).toHaveLength(1);
    expect(restoredRevisions[0]?.status).toBe("proposed");
    expect(restoredRevisions[0]?.revisedContent).toBe("AI 审校建议全文内容。");

    const restoredCanon = reviews.listCanonChangeSets(restoredProjectId);
    expect(restoredCanon).toHaveLength(1);
    expect(restoredCanon[0]?.status).toBe("candidate");

    const restoredRuns = runs.listRuns(restoredProjectId);
    expect(restoredRuns).toHaveLength(1);
    expect(restoredRuns[0]?.status).toBe("failed_recoverable");
    const restoredStreams = streams.listForRun(restoredRuns[0]!.id);
    expect(restoredStreams).toHaveLength(1);
    expect(restoredStreams[0]?.status).toBe("interrupted");
    expect(restoredStreams[0]?.content).toBe("中断前已经生成的半章内容……");

    // CRITICAL: Restoring historical/interrupted runs must NEVER enqueue runnable jobs!
    expect(
      runs.leaseNext(
        "after-backup-restore",
        "2026-12-18T00:10:00.000Z",
        60_000,
      ),
    ).toBeNull();
    db.close();
  });
});
