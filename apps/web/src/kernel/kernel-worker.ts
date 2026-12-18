/// <reference lib="webworker" />
/**
 * M3/Nimi 浏览器内核 Worker：镜像 app.ts 的装配，宿主是 RouteTable +
 * postMessage 事件桥。
 *
 * 在 Nimi 双端模式（managed-web / web）下：
 * - 等待主线程发送 `{ type: "init", nimiMode, poolName, filename, initialBytes, slotStatus }`，
 *   按访客/账号隔离 OPFS SAHPool，并在水合时导入一致快照。
 * - 所有模型生成与可选向量调用均经 Worker↔Main 有类型 RPC 转交主线程 `@nimiplatform/app-shell` SDK scope。
 * - 启动时统一中断孤儿在途运行/调用/流（`interruptOrphanedRuns` + `interruptOrphaned`），
 *   绝不在刷新后静默重排外部计费任务。
 * - 仅在保存、修订采纳、任务检查点/终态时发出 `nimi:db:dirty`，绝不在 `text.delta` 流式片段上触发整库上传；
 *   导出快照前强制执行凭据清理与 `PRAGMA wal_checkpoint(TRUNCATE)`。
 */
import {
  assertNoPersistedCredentials,
  createOpfsSahpoolDriver,
  NarrativeDatabase,
  sanitizeDatabaseCredentials,
  SqliteAssignmentRepository,
  SqliteAutomationRepository,
  SqliteLlmCallRepository,
  SqliteModelRepository,
  SqliteProjectRepository,
  SqliteRunRepository,
  SqliteRunStreamRepository,
} from "@narralume/persistence/browser";
import {
  AssistantToolExecutor,
  AutopilotCoordinator,
  DeliveryService,
  LongGoalCoordinator,
  mapRouteError,
  registerAgentSkillRoutes,
  registerAssistantRoutes,
  registerAutomationRoutes,
  registerCanonCandidateRoutes,
  registerDeliveryRoutes,
  registerLongNovelRoutes,
  registerProjectCoverRoutes,
  registerProviderRoutes,
  registerReviewRoutes,
  registerRunRoutes,
  registerStoryRoutes,
  registerStudioRoutes,
  registerTemplateRoutes,
  RouteTable,
  RunCoordinator,
  seedDemoRelayProvider,
  seedEnvironmentModelConfig,
  seedHarnessTemplates,
  ServerEventHub,
} from "@narralume/services";
import {
  AssistantWorkerSuite,
  AutomationWorkerSuite,
  CanonCandidateWorkerSuite,
  ChapterWorkerSuite,
  CollaborationWorkerSuite,
  DeliveryWorkerSuite,
  GatewayNarrativeModelClient,
  type NarrativeModelClient,
} from "@narralume/narrative";
import { HarnessSupervisor } from "@narralume/harness";

import { createRelayFetch } from "./relay-fetch";
import { exceedsTrialRelayAutopilotLimit } from "../lib/trial-policy";
import {
  EMPTY_SLOT_AVAILABILITY,
  NIMI_KERNEL_WORKER_NAME,
  type KernelInboundMessage,
  type KernelInitMessage,
  type KernelLibrarySummary,
  type KernelOutboundMessage,
  type KernelStartupRecoverySummary,
} from "./nimi-bridge-protocol";
import {
  NimiWorkerNarrativeModelClient,
  seedNimiRuntimeModelRows,
} from "./nimi-model-client";

const post = (message: KernelOutboundMessage, transfer?: Transferable[]) =>
  transfer ? self.postMessage(message, transfer) : self.postMessage(message);

function isCompiledNimiWorker(): boolean {
  const workerName =
    typeof self !== "undefined" && "name" in self
      ? String((self as { name?: unknown }).name ?? "")
      : "";
  return (
    workerName === NIMI_KERNEL_WORKER_NAME ||
    Boolean(
      (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown })
        .__NIMI_APP_SHELL_BOOTSTRAP__,
    ) ||
    import.meta.env.VITE_NIMI_MODE === "1"
  );
}

/* 在线体验站（VITE_TRIAL_MODE）构建期开关（M5）；Nimi 构建永久关闭。 */
const trialMode = !isCompiledNimiWorker() && import.meta.env.VITE_TRIAL_MODE === "1";

const noopLog = {
  warn: (): void => {},
};

const READ_ONLY_POST_PATH_PATTERNS = [
  /\/retrieval\/search$/u,
  /\/dry-run$/u,
  /^\/api\/providers\/test$/u,
];

const NIMI_LOCKED_PROVIDER_PATH_PATTERN =
  /^\/api\/(?:providers|models|assignments)(?:\/|$)/u;

function waitForInitConfig(): Promise<KernelInitMessage> {
  if (!isCompiledNimiWorker()) {
    return Promise.resolve({
      type: "init",
      nimiMode: false,
      poolName: "narralume-pool",
      filename: "narralume.sqlite",
    });
  }
  return new Promise<KernelInitMessage>((resolve) => {
    const onMessage = (event: MessageEvent<KernelInboundMessage>) => {
      if (event.data?.type === "init") {
        self.removeEventListener("message", onMessage);
        resolve(event.data);
      }
    };
    self.addEventListener("message", onMessage);
  });
}

function readLibrarySummary(database: NarrativeDatabase): KernelLibrarySummary {
  const projects = database.raw
    .prepare(
      "SELECT title FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC",
    )
    .all() as unknown as Array<{ title: string }>;
  const countOf = (sql: string): number => {
    const row = database.raw.prepare(sql).get() as
      | { count?: number | bigint }
      | undefined;
    return Number(row?.count ?? 0);
  };
  return {
    migration: database.currentMigration(),
    projectCount: projects.length,
    projectTitles: projects.map((row) => row.title),
    documentCount: countOf(
      "SELECT COUNT(*) AS count FROM documents WHERE archived_at IS NULL",
    ),
    versionCount: countOf("SELECT COUNT(*) AS count FROM document_versions"),
    annotationCount: countOf("SELECT COUNT(*) AS count FROM document_comments"),
    openSuggestionCount:
      countOf(
        "SELECT COUNT(*) AS count FROM edit_proposals WHERE status = 'proposed'",
      ) +
      countOf(
        "SELECT COUNT(*) AS count FROM revision_proposals WHERE status = 'proposed'",
      ) +
      countOf(
        "SELECT COUNT(*) AS count FROM canon_change_sets WHERE status = 'candidate'",
      ) +
      countOf(
        "SELECT COUNT(*) AS count FROM foundation_candidate_sets WHERE status = 'open'",
      ),
    interruptedRunCount: countOf(
      "SELECT COUNT(*) AS count FROM runs WHERE status = 'failed_recoverable'",
    ),
  };
}

function isMutatingRoute(method: string, path: string): boolean {
  if (method === "GET") return false;
  return !READ_ONLY_POST_PATH_PATTERNS.some((pattern) => pattern.test(path));
}

async function boot(): Promise<void> {
  const init = await waitForInitConfig();
  const nimiMode = init.nimiMode || isCompiledNimiWorker();
  const driver = await createOpfsSahpoolDriver({
    poolName: init.poolName,
    filename: init.filename,
    ...(init.initialBytes ? { initialBytes: init.initialBytes } : {}),
  });
  const database = new NarrativeDatabase(init.filename, driver);
  database.migrate();

  const projects = new SqliteProjectRepository(database);
  const purgeExpiredProjects = () =>
    projects.purgeExpired(new Date().toISOString());
  purgeExpiredProjects();
  const purgeTimer = setInterval(purgeExpiredProjects, 60 * 60 * 1000);

  if (nimiMode) {
    seedNimiRuntimeModelRows(
      database,
      init.slotStatus ?? EMPTY_SLOT_AVAILABILITY,
    );
  } else {
    // 浏览器内核没有进程环境变量；模型配置完全来自用户显式录入。
    seedEnvironmentModelConfig(database, {});
  }
  seedHarnessTemplates(database);

  // M4 demo 中继 provider：仅限非 Nimi 体验构建启用。
  const relayUrl = nimiMode
    ? undefined
    : (import.meta.env.VITE_DEMO_RELAY_URL as string | undefined);
  const relayModel = nimiMode
    ? undefined
    : (import.meta.env.VITE_DEMO_RELAY_MODEL as string | undefined);
  if (relayUrl && relayModel) {
    seedDemoRelayProvider(database, {
      relayBaseUrl: relayUrl,
      model: relayModel,
    });
  }
  const relayOrigin = relayUrl ? new URL(relayUrl).origin : null;
  const credentialedModelFetch = relayOrigin
    ? createRelayFetch(relayOrigin)
    : undefined;

  let mutationSeq = 0;
  let dirtyTimer: ReturnType<typeof setTimeout> | null = null;
  const markDirty = (reason: string, immediate = false) => {
    if (!nimiMode) return;
    mutationSeq += 1;
    const seq = mutationSeq;
    if (dirtyTimer !== null) {
      clearTimeout(dirtyTimer);
      dirtyTimer = null;
    }
    if (immediate) {
      post({ type: "nimi:db:dirty", mutationSeq: seq, reason });
      return;
    }
    // Coalesce burst mutations inside one user action while staying responsive.
    dirtyTimer = setTimeout(() => {
      dirtyTimer = null;
      post({ type: "nimi:db:dirty", mutationSeq: seq, reason });
    }, 120);
  };

  const events = new ServerEventHub();
  events.add((frame) => post({ type: "sse", frame }));

  const streams = new SqliteRunStreamRepository(database);
  const observeModelEvent = (
    runId: string,
    stepId: string,
    event: Parameters<NonNullable<ConstructorParameters<typeof GatewayNarrativeModelClient>[2]>>[2],
  ) => {
    const now = new Date().toISOString();
    // Keep text.delta ephemeral/local inside OPFS; NEVER trigger Runtime DB upload per token!
    if (event.type === "text.delta") {
      streams.appendText(runId, stepId, event.text, now);
    }
    if (event.type === "response.completed") {
      streams.markStatus(runId, stepId, "completed", now);
    }
    if (event.type === "error") {
      streams.markStatus(runId, stepId, "interrupted", now);
    }
    events.broadcast(
      { type: "model.event", runId, event: { stepId, ...event } },
      "model.event",
    );
  };

  let nimiModelClient: NimiWorkerNarrativeModelClient | null = null;
  let modelClient: NarrativeModelClient;
  if (nimiMode) {
    nimiModelClient = new NimiWorkerNarrativeModelClient(
      database,
      {
        postStreamRequest: (payload) =>
          post({ type: "nimi:model:stream", ...payload }),
        postCancel: (requestId) => post({ type: "nimi:model:cancel", requestId }),
        postEmbedRequest: (payload) =>
          post({ type: "nimi:model:embed", ...payload }),
      },
      init.slotStatus ?? EMPTY_SLOT_AVAILABILITY,
      observeModelEvent,
    );
    modelClient = nimiModelClient;
  } else {
    modelClient = new GatewayNarrativeModelClient(
      database,
      {},
      observeModelEvent,
      credentialedModelFetch,
    );
  }

  const workers = {
    ...new AssistantWorkerSuite(database, modelClient).registry(),
    ...new CanonCandidateWorkerSuite(database, modelClient).registry(),
    ...new ChapterWorkerSuite(database, modelClient).registry(),
    ...new AutomationWorkerSuite(database, modelClient).registry(),
    ...new CollaborationWorkerSuite(database, modelClient).registry(),
    ...new DeliveryWorkerSuite(database, modelClient).registry(),
  };
  const runStore = new SqliteRunRepository(database);
  database.onRunEvent((event) => {
    events.broadcast(
      {
        type: "run.event",
        runId: event.runId,
        stepId: event.stepId,
        sequence: event.sequence,
        eventType: event.type,
        payload: event.payload,
      },
      "run.event",
    );
  });

  // 刷新恢复（修复审计缺口 #1）：
  // 标记所有遗留在途运行、LLM 调用与流为中断并暂停自动续跑队列，
  // 绝不在页面重启后静默重新排队可能已计费的外部模型请求。
  const recoveryNow = new Date().toISOString();
  const runRecovery = runStore.interruptOrphanedRuns(recoveryNow);
  const interruptedCalls = new SqliteLlmCallRepository(
    database,
  ).interruptOrphaned(recoveryNow);
  const interruptedStreams = streams.interruptOrphaned(recoveryNow);
  const recovery: KernelStartupRecoverySummary = {
    ...runRecovery,
    interruptedCalls,
    interruptedStreams,
  };

  let autopilotCoordinator: AutopilotCoordinator | null = null;
  let assistantAutoExecutor: AssistantToolExecutor | null = null;
  let longGoalCoordinatorRef: LongGoalCoordinator | null = null;
  const supervisor = new HarnessSupervisor(runStore, workers, {
    onAction: (runId, action) => {
      events.broadcast(
        { type: "run.status", runId, status: action.type, action },
        "run.status",
      );
      autopilotCoordinator?.wake();
      if (action.type === "complete_run" && assistantAutoExecutor) {
        try {
          assistantAutoExecutor.runAutoActivitiesForTurn(runId);
        } catch (error) {
          console.error("assistant auto execution failed", error);
        }
      }
      if (
        (action.type === "complete_run" || action.type === "fail_run") &&
        longGoalCoordinatorRef
      ) {
        try {
          const run = runStore.getRun(runId);
          const goalId =
            run && typeof run.policy.assistantLongGoalId === "string"
              ? run.policy.assistantLongGoalId
              : null;
          if (goalId) longGoalCoordinatorRef.advance(goalId);
        } catch (error) {
          console.error("long goal advance failed", error);
        }
      }
      if (
        action.type === "complete_run" ||
        action.type === "fail_run" ||
        action.type === "cancel_run" ||
        action.type === "pause_run" ||
        action.type === "await_user" ||
        action.type === "start_step"
      ) {
        markDirty(`run:${action.type}`, action.type !== "start_step");
      }
    },
  });
  const coordinator = new RunCoordinator(
    supervisor,
    (error) => console.error("run coordinator failed", error),
    () => runStore.nextQueuedAvailableAt(),
  );
  autopilotCoordinator = new AutopilotCoordinator(
    database,
    coordinator,
    (sessionId, action) => {
      events.broadcast(
        { type: "autopilot.status", sessionId, action },
        "autopilot.status",
      );
      if (longGoalCoordinatorRef) {
        try {
          const session = new SqliteAutomationRepository(database).getSession(
            sessionId,
          );
          const goalId =
            session &&
            typeof session.chapterPolicy.assistantLongGoalId === "string"
              ? session.chapterPolicy.assistantLongGoalId
              : null;
          if (goalId) longGoalCoordinatorRef.advance(goalId);
        } catch (error) {
          console.error("long goal session advance failed", error);
        }
      }
      markDirty("autopilot:status");
    },
    (error) => console.error("autopilot coordinator failed", error),
    () => new Date(),
    true,
    {},
  );
  const longGoalCoordinator = new LongGoalCoordinator(database, {
    runCoordinator: coordinator,
    autopilotCoordinator,
    enableBackgroundWorker: true,
    environment: {},
  });
  longGoalCoordinatorRef = longGoalCoordinator;
  assistantAutoExecutor = new AssistantToolExecutor(database, {
    runCoordinator: coordinator,
    autopilotCoordinator,
    longGoalCoordinator,
    enableBackgroundWorker: true,
    environment: {},
  });

  const table = new RouteTable();
  registerStoryRoutes(table, database, {
    coordinator,
    enableBackgroundWorker: true,
    environment: {},
  });
  registerProjectCoverRoutes(table, database);
  registerAgentSkillRoutes(table, database);
  registerProviderRoutes(table, database, { environment: {} });
  registerRunRoutes(table, database, {
    coordinator,
    enableBackgroundWorker: true,
    environment: {},
  });
  registerReviewRoutes(table, database, {
    onSettlementDecisionResolved: () => {
      coordinator.wake();
      autopilotCoordinator.wake();
    },
  });
  registerLongNovelRoutes(table, database);
  registerTemplateRoutes(table, database);
  registerAutomationRoutes(table, database, {
    coordinator: autopilotCoordinator,
    runCoordinator: coordinator,
    enableBackgroundWorker: true,
    environment: {},
    ...(trialMode
      ? {
          beforeCreateAutopilotSession: (input: {
            targetChapters: number;
          }) => {
            const assignment = new SqliteAssignmentRepository(database).get(
              "writing",
            );
            const model = assignment
              ? new SqliteModelRepository(database).get(assignment.modelId)
              : null;
            if (
              exceedsTrialRelayAutopilotLimit(
                model?.providerId,
                input.targetChapters,
              )
            ) {
              throw {
                code: "trial.autopilot_chapter_limit",
                statusCode: 403,
                message:
                  "The built-in trial model writes at most 3 chapters per run; add your own model channel in Settings to continue.",
              };
            }
          },
        }
      : {}),
  });
  registerAssistantRoutes(table, database, {
    runCoordinator: coordinator,
    autopilotCoordinator,
    longGoalCoordinator,
    enableBackgroundWorker: true,
    environment: {},
  });
  registerCanonCandidateRoutes(table, database, {
    runCoordinator: coordinator,
    enableBackgroundWorker: true,
    environment: {},
  });
  registerStudioRoutes(table, database, {
    coordinator,
    enableBackgroundWorker: true,
    environment: {},
  });
  registerDeliveryRoutes(table, database, {
    coordinator,
    enableBackgroundWorker: true,
    environment: {},
  });

  table.route("GET", "/api/health", async () => ({
    status: 200,
    body: {
      status: "ok",
      service: "narralume",
      version: "0.2.0",
      database: { status: "ready", migration: database.currentMigration() },
      now: new Date().toISOString(),
    },
  }));
  table.route("GET", "/api/events", async () => ({
    status: 200,
    body: { at: new Date().toISOString() },
  }));
  // 下载我的库（D6）：在 Nimi 模式下先清理凭据并执行 WAL TRUNCATE checkpoint。
  table.route("GET", "/api/system/database-download", async () => {
    if (nimiMode) {
      sanitizeDatabaseCredentials(database, { preserveNimiRuntime: true });
      assertNoPersistedCredentials(database);
    }
    const bytes = await database.raw.exportBytes?.();
    if (!bytes) {
      return {
        status: 501,
        body: {
          error: {
            code: "download.unsupported",
            message: "The current driver does not support library export",
          },
        },
      };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return {
      status: 200,
      body: bytes,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="narralume-${stamp}.sqlite"`,
      },
    };
  });

  if (
    recovery.interruptedRuns > 0 ||
    recovery.pausedQueuedRuns > 0 ||
    recovery.interruptedCalls > 0 ||
    recovery.interruptedStreams > 0
  ) {
    markDirty("startup:orphan_interruption", true);
  }

  post({ type: "ready", recovery });

  const deliveryService = new DeliveryService(database);
  let shuttingDown = false;

  self.addEventListener("message", (event: MessageEvent<KernelInboundMessage>) => {
    const message = event.data;
    if (!message || typeof message !== "object") return;

    if (message.type === "nimi:model:event") {
      nimiModelClient?.handleModelEvent(message);
      return;
    }
    if (message.type === "nimi:model:done") {
      nimiModelClient?.handleModelDone(message);
      return;
    }
    if (message.type === "nimi:model:embed:result") {
      nimiModelClient?.handleEmbedResult(message);
      return;
    }
    if (message.type === "nimi:slots:update") {
      nimiModelClient?.updateSlotStatus(message.slotStatus);
      return;
    }

    if (message.type === "nimi:db:summary") {
      try {
        post({
          type: "nimi:db:summary:result",
          id: message.id,
          ok: true,
          summary: readLibrarySummary(database),
        });
      } catch (error) {
        post({
          type: "nimi:db:summary:result",
          id: message.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (message.type === "nimi:db:export") {
      void (async () => {
        try {
          if (nimiMode) {
            sanitizeDatabaseCredentials(database, { preserveNimiRuntime: true });
            assertNoPersistedCredentials(database);
          }
          if (!database.raw.checkpointAndExportBytes) {
            throw new Error(
              "Current SQLite driver does not support WAL-checkpointed export",
            );
          }
          const { bytes, checkpoint } =
            await database.raw.checkpointAndExportBytes();
          const summary = readLibrarySummary(database);
          const copy = new Uint8Array(bytes);
          post(
            {
              type: "nimi:db:export:result",
              id: message.id,
              ok: true,
              bytes: copy,
              checkpoint,
              summary,
            },
            [copy.buffer],
          );
        } catch (error) {
          post({
            type: "nimi:db:export:result",
            id: message.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (message.type === "nimi:guest:export-bundles") {
      void (async () => {
        try {
          const allProjects = projects.list({ includeArchived: true });
          const now = new Date().toISOString();
          const bundles: unknown[] = [];
          for (const project of allProjects) {
            const exported = await deliveryService.exportProject(
              project.id,
              "narrative-bundle",
              now,
              {
                versionMode: "history",
                includeAnnotations: true,
                includeRuns: true,
              },
            );
            const jsonText = new TextDecoder().decode(exported.bytes);
            bundles.push(JSON.parse(jsonText));
          }
          post({
            type: "nimi:guest:export-bundles:result",
            id: message.id,
            ok: true,
            bundles,
          });
        } catch (error) {
          post({
            type: "nimi:guest:export-bundles:result",
            id: message.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (message.type === "nimi:account:import-bundles") {
      void (async () => {
        try {
          const now = new Date().toISOString();
          const importedProjectIds: string[] = [];
          for (const bundle of message.bundles) {
            const bytes = new TextEncoder().encode(JSON.stringify(bundle));
            let binary = "";
            const stride = 32_768;
            for (let offset = 0; offset < bytes.length; offset += stride) {
              binary += String.fromCharCode(
                ...bytes.subarray(offset, offset + stride),
              );
            }
            const contentBase64 = btoa(binary);
            const bundleTitle =
              bundle &&
              typeof bundle === "object" &&
              "project" in bundle &&
              bundle.project &&
              typeof bundle.project === "object" &&
              "title" in bundle.project &&
              typeof bundle.project.title === "string"
                ? bundle.project.title
                : undefined;
            const batch = await deliveryService.previewImport({
              targetProjectId: null,
              format: "narrative-bundle",
              filename: "guest-draft.narrative.json",
              contentBase64,
              now,
            });
            const applied = deliveryService.applyImport({
              batchId: batch.batch.id,
              selectedCandidateIds: batch.candidates.map(
                (candidate) => candidate.id,
              ),
              ...(bundleTitle ? { projectTitle: bundleTitle } : {}),
              now,
            });
            importedProjectIds.push(applied.projectId);
          }
          if (importedProjectIds.length > 0) {
            markDirty("guest:import", true);
          }
          post({
            type: "nimi:account:import-bundles:result",
            id: message.id,
            ok: true,
            importedProjectIds,
          });
        } catch (error) {
          post({
            type: "nimi:account:import-bundles:result",
            id: message.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (message.type === "nimi:shutdown") {
      void (async () => {
        shuttingDown = true;
        clearInterval(purgeTimer);
        if (dirtyTimer !== null) {
          clearTimeout(dirtyTimer);
          dirtyTimer = null;
        }
        try {
          nimiModelClient?.abortAllPending("Nimi worker shutting down");
          if (message.wipePool && database.raw.wipePool) {
            await database.raw.wipePool();
          } else if (database.raw.releasePool) {
            await database.raw.releasePool();
          } else {
            database.close();
          }
          post({ type: "nimi:shutdown:result", id: message.id, ok: true });
        } catch (error) {
          post({
            type: "nimi:shutdown:result",
            id: message.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (message.type !== "request" || shuttingDown) return;
    void (async () => {
      try {
        if (
          nimiMode &&
          message.method !== "GET" &&
          NIMI_LOCKED_PROVIDER_PATH_PATTERN.test(message.path)
        ) {
          post({
            type: "response",
            id: message.id,
            ok: false,
            status: 403,
            error: {
              code: "nimi.models_managed_by_center",
              message:
                "Models and credentials are managed in Nimi Center; NarraLume does not store third-party provider keys.",
            },
          });
          return;
        }
        const response = await table.dispatch(message.method, message.path, {
          query: message.query,
          body: message.body,
          headers: message.headers,
          log: noopLog,
        });
        if (
          response.status < 400 &&
          isMutatingRoute(message.method, message.path)
        ) {
          markDirty(
            `${message.method} ${message.path}`,
            /\/(?:versions|restore|decision|apply|backups)/.test(message.path),
          );
        }
        const transfer: Transferable[] = [];
        if (response.body instanceof Uint8Array) {
          transfer.push(response.body.buffer as ArrayBuffer);
        }
        post(
          {
            type: "response",
            id: message.id,
            ok: true,
            status: response.status,
            ...(response.headers ? { headers: { ...response.headers } } : {}),
            body: response.body,
          },
          transfer,
        );
      } catch (error) {
        post({
          type: "response",
          id: message.id,
          ok: false,
          error: mapRouteError(error),
        });
      }
    })();
  });
}

boot().catch((error: unknown) => {
  post({
    type: "fatal",
    message: error instanceof Error ? error.message : String(error),
  });
});
