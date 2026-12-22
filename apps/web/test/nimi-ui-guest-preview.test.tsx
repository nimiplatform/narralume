// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ErrorNote } from "../src/components/error-note";
import { setLocale } from "../src/i18n";
import {
  bootKernel,
  configureKernelSession,
  shutdownAndResetKernel,
} from "../src/kernel/kernel-client";
import {
  EMPTY_SLOT_AVAILABILITY,
  NIMI_KERNEL_WORKER_NAME,
} from "../src/kernel/nimi-bridge-protocol";
import {
  resetDriverModeForTests,
  resolveDriverMode,
} from "../src/kernel/transport";
import { matchAiRouteGuard } from "../src/nimi/ai-route-guard";
import { NimiConnectionRequiredError } from "../src/nimi/env";
import {
  NimiGuestImportDialog,
  NimiLibraryBanner,
} from "../src/nimi/library-bar";
import { resetNimiLibraryQueryCache } from "../src/nimi/query-reset";
import {
  nimiSessionController,
  type NimiLibrarySnapshot,
} from "../src/nimi/session-controller";
import { SettingsWorkspace } from "../src/workspaces/settings";

function makeLibrarySnapshot(
  patch: Partial<NimiLibrarySnapshot> = {},
): NimiLibrarySnapshot {
  return {
    nimiMode: true,
    mode: "guest",
    syncState: "guest-local",
    accountLabel: null,
    viewKey: null,
    revision: 0,
    lastConfirmedAt: null,
    dirty: false,
    lastError: null,
    conflict: null,
    conflictSnapshots: [],
    pendingGuestImport: null,
    hasDeferredGuestDrafts: false,
    lastRecovery: null,
    slotStatus: EMPTY_SLOT_AVAILABILITY,
    ...patch,
  };
}

afterEach(() => {
  cleanup();
  setLocale("zh-CN");
  delete (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown })
    .__NIMI_APP_SHELL_BOOTSTRAP__;
  resetDriverModeForTests();
  vi.restoreAllMocks();
});

describe("Nimi guest-preview UI, route guard & locked local transport", () => {
  it("guards user-initiated AI routes while allowing local guest writing, annotations, history, and export", () => {
    // AI routes -> guarded with appropriate slot
    expect(matchAiRouteGuard("POST", "/api/projects/p1/runs/chapter")?.slotId).toBe("writing");
    expect(
      matchAiRouteGuard("POST", "/api/projects/p1/studio/documents/d1/selection-edits")?.slotId,
    ).toBe("writing");
    expect(
      matchAiRouteGuard("POST", "/api/projects/p1/documents/d1/reviews")?.slotId,
    ).toBe("review");
    expect(
      matchAiRouteGuard("POST", "/api/projects/p1/autopilot/sessions")?.slotId,
    ).toBe("planning");
    expect(matchAiRouteGuard("POST", "/api/projects/with-foundation")?.slotId).toBe(
      "planning",
    );
    expect(
      matchAiRouteGuard("POST", "/api/assistant/conversations/c1/messages")?.slotId,
    ).toBe("writing");
    expect(
      matchAiRouteGuard(
        "POST",
        "/api/cocreate/sessions/s1/turns",
        JSON.stringify({ generateReply: true, content: "继续" }),
      )?.slotId,
    ).toBe("writing");

    // Manual local / guest-safe operations -> NOT blocked!
    expect(matchAiRouteGuard("POST", "/api/projects")).toBeNull();
    expect(
      matchAiRouteGuard("PUT", "/api/projects/p1/studio/documents/d1/draft"),
    ).toBeNull();
    expect(
      matchAiRouteGuard("POST", "/api/projects/p1/documents/d1/versions"),
    ).toBeNull();
    expect(
      matchAiRouteGuard("POST", "/api/projects/p1/studio/documents/d1/comments"),
    ).toBeNull();
    expect(
      matchAiRouteGuard("POST", "/api/projects/p1/documents/d1/restore"),
    ).toBeNull();
    expect(
      matchAiRouteGuard("GET", "/api/projects/p1/exports/docx"),
    ).toBeNull();
    expect(
      matchAiRouteGuard(
        "POST",
        "/api/cocreate/sessions/s1/turns",
        JSON.stringify({ generateReply: false, content: "手动记一段" }),
      ),
    ).toBeNull();
    expect(
      matchAiRouteGuard(
        "POST",
        "/api/runs/r1/actions",
        JSON.stringify({ action: "cancel" }),
      ),
    ).toBeNull();
  });

  it("renders a calm non-alert prompt for NimiConnectionRequiredError instead of a red failure banner", () => {
    const err = new NimiConnectionRequiredError(
      {
        ok: false,
        reasonCode: "NIMI_CONNECTION_REQUIRED",
        reason: "signed-out",
        prompted: true,
      },
      { feature: "章节 AI 写作" },
    );

    render(<ErrorNote error={err} title="不应该出现的报错标题" />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveClass("error-note--nimi-prompt");
    expect(screen.queryByText("不应该出现的报错标题")).toBeNull();
  });

  it("hides upstream provider API key UI and renders all 4 <nimi-model-pill> slots in Settings when running in Nimi mode", () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "managed-web" };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/settings"]}>
          <SettingsWorkspace />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const pills = [...container.querySelectorAll("nimi-model-pill")].map((el) =>
      el.getAttribute("slot-id"),
    );
    expect(pills).toEqual(["writing", "planning", "review", "embedding"]);

    // Upstream provider/API-key management & Node server driver switch must be hidden!
    expect(container.querySelector(".settings__channel-management")).toBeNull();
    expect(screen.queryByText("CHANNELS")).toBeNull();
    expect(screen.queryByText("DRIVER")).toBeNull();
  });

  it("locks transport permanently to browser local kernel in Nimi builds without probing /api/health", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "web" };
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const mode = await resolveDriverMode();
    expect(mode).toBe("local");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("spawns the Nimi kernel Worker with name 'narralume-nimi-kernel' and sends the typed init handshake", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "managed-web" };

    const constructed: Array<{ options: WorkerOptions | undefined }> = [];
    const posted: unknown[] = [];
    const originalWorker = globalThis.Worker;

    class FakeWorker {
      private readonly listeners = new Map<string, Set<(e: MessageEvent) => void>>();
      constructor(_url: string | URL, options?: WorkerOptions) {
        constructed.push({ options });
      }
      addEventListener(type: string, listener: (e: MessageEvent) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(listener);
      }
      removeEventListener(type: string, listener: (e: MessageEvent) => void) {
        this.listeners.get(type)?.delete(listener);
      }
      postMessage(data: unknown) {
        posted.push(data);
        if (!data || typeof data !== "object") return;
        const msg = data as { type?: unknown; id?: string };
        if (msg.type === "init") {
          queueMicrotask(() => {
            for (const fn of this.listeners.get("message") ?? []) {
              fn({ data: { type: "ready" } } as MessageEvent);
            }
          });
        } else if (msg.type === "nimi:shutdown" && msg.id) {
          queueMicrotask(() => {
            for (const fn of this.listeners.get("message") ?? []) {
              fn({
                data: { type: "nimi:shutdown:result", id: msg.id, ok: true },
              } as MessageEvent);
            }
          });
        }
      }
      terminate() {}
    }

    globalThis.Worker = FakeWorker as unknown as typeof Worker;
    try {
      await shutdownAndResetKernel({ wipePool: false, reason: "test setup" });
      configureKernelSession({
        nimiMode: true,
        poolName: "narralume-guest",
        filename: "narralume-guest.sqlite",
      });
      await bootKernel();

      expect(constructed).toHaveLength(1);
      expect(constructed[0]?.options?.name).toBe(NIMI_KERNEL_WORKER_NAME);
      expect(posted[0]).toMatchObject({
        type: "init",
        nimiMode: true,
        poolName: "narralume-guest",
        filename: "narralume-guest.sqlite",
      });
    } finally {
      await shutdownAndResetKernel({ wipePool: false, reason: "test cleanup" });
      configureKernelSession(null);
      globalThis.Worker = originalWorker;
    }
  });

  it("refetches active mounted queries and purges inactive cache entries on resetNimiLibraryQueryCache (direct Studio reload regression)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Seed an inactive cached query from a previous session (must be purged).
    queryClient.setQueryData(["project", "old-account-proj"], {
      title: "Private Old Account Book",
    });

    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let fetchCount = 0;

    function DeepLinkedStudioProbe() {
      const query = useQuery({
        queryKey: ["project", "p1", "studio", "documents"],
        queryFn: async () => {
          fetchCount += 1;
          await barrier;
          return { title: "盐库手记", body: "TRACK2-NARRALUME-RUNTIME-PERSIST-OK" };
        },
      });
      if (query.isPending) return <div data-testid="studio-skeleton">loading…</div>;
      return <div data-testid="studio-ready">{query.data?.body}</div>;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <DeepLinkedStudioProbe />
      </QueryClientProvider>,
    );

    // Mounted Studio route starts pending while waiting on startup preBootBarrier
    expect(screen.getByTestId("studio-skeleton")).toBeInTheDocument();
    expect(fetchCount).toBe(1);

    // Library reset fires before barrier releases (exact authenticated reload timing!)
    resetNimiLibraryQueryCache(queryClient);

    // Inactive previous-account entry must be purged immediately
    expect(queryClient.getQueryData(["project", "old-account-proj"])).toBeUndefined();

    // Release barrier -> active Studio observer MUST refetch and exit skeleton state!
    releaseBarrier();
    await waitFor(() => {
      expect(screen.getByTestId("studio-ready")).toHaveTextContent(
        "TRACK2-NARRALUME-RUNTIME-PERSIST-OK",
      );
    });
    expect(fetchCount).toBeGreaterThanOrEqual(2);
  });

  it("renders nothing (0px top chrome) in NimiLibraryBanner for normal guest and normal connected states", () => {
    setLocale("en");
    const silentStates: NimiLibrarySnapshot[] = [
      makeLibrarySnapshot({ nimiMode: false }),
      makeLibrarySnapshot({ mode: "guest", syncState: "guest-local", dirty: false }),
      makeLibrarySnapshot({ mode: "guest", syncState: "guest-local", dirty: true }),
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "hydrating",
        accountLabel: "Alice",
      }),
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "syncing",
        accountLabel: "Alice",
        dirty: true,
      }),
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "confirmed",
        accountLabel: "Alice",
        revision: 4,
        lastConfirmedAt: "2026-12-18T08:00:00.000Z",
      }),
      // Clean transient disconnect (no uncommitted edits): owned by <nimi-shell> recovery bar
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "dirty-offline",
        accountLabel: "Alice",
        dirty: false,
      }),
    ];

    for (const snapshot of silentStates) {
      vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(snapshot);
      const { container, unmount } = render(<NimiLibraryBanner />);
      expect(container.firstChild).toBeNull();
      unmount();
    }
  });

  it("renders transient notices in NimiLibraryBanner only for conflict, error, dirty-offline edits, and interrupted-run recovery", async () => {
    setLocale("en");
    const keepLocalSpy = vi
      .spyOn(nimiSessionController, "resolveConflictKeepLocal")
      .mockResolvedValue(undefined);
    const useRemoteSpy = vi
      .spyOn(nimiSessionController, "resolveConflictUseRemote")
      .mockResolvedValue(undefined);
    const syncSpy = vi
      .spyOn(nimiSessionController, "requestSyncToNimiPc")
      .mockResolvedValue(true);

    // 1. Conflict notice with both resolution actions
    vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "conflict",
        accountLabel: "Alice",
        dirty: true,
      }),
    );
    const conflictView = render(<NimiLibraryBanner />);
    expect(
      conflictView.container.querySelector(".nimi-library-bar"),
    ).toBeInTheDocument();
    expect(screen.getByText("Library sync conflict")).toBeInTheDocument();
    const keepLocalBtn = screen.getByRole("button", { name: "Keep Local Copy" });
    const useRemoteBtn = screen.getByRole("button", {
      name: "Load Nimi PC Version",
    });
    fireEvent.click(keepLocalBtn);
    await waitFor(() => expect(useRemoteBtn).toBeEnabled());
    fireEvent.click(useRemoteBtn);
    await waitFor(() => expect(useRemoteBtn).toBeEnabled());
    expect(keepLocalSpy).toHaveBeenCalledTimes(1);
    expect(useRemoteSpy).toHaveBeenCalledTimes(1);
    conflictView.unmount();

    // 2. Sync error notice with Sync Now retry
    vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "error",
        accountLabel: "Alice",
        lastError: "Storage quota exceeded",
      }),
    );
    const errorView = render(<NimiLibraryBanner />);
    expect(screen.getByText("Library sync failed")).toBeInTheDocument();
    expect(screen.getByText("Storage quota exceeded")).toBeInTheDocument();
    const retryBtn = screen.getByRole("button", { name: "Sync Now" });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(retryBtn).toBeEnabled());
    expect(syncSpy).toHaveBeenCalledTimes(1);
    errorView.unmount();

    // 3. Offline with uncommitted local edits
    vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "dirty-offline",
        accountLabel: "Alice",
        dirty: true,
      }),
    );
    const offlineView = render(<NimiLibraryBanner />);
    expect(screen.getByText("Unsynced local edits")).toBeInTheDocument();
    const syncOfflineBtn = screen.getByRole("button", { name: "Sync Now" });
    fireEvent.click(syncOfflineBtn);
    await waitFor(() => expect(syncOfflineBtn).toBeEnabled());
    expect(syncSpy).toHaveBeenCalledTimes(2);
    offlineView.unmount();

    // 4. Interrupted AI run recovery notice (renders recovery bar only, dismisses to null)
    vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "confirmed",
        accountLabel: "Alice",
        lastRecovery: {
          interruptedRuns: 2,
          pausedQueuedRuns: 1,
          interruptedCalls: 0,
          interruptedStreams: 0,
        },
      }),
    );
    const recoveryView = render(<NimiLibraryBanner />);
    expect(recoveryView.container.querySelector(".nimi-library-bar")).toBeNull();
    expect(
      recoveryView.container.querySelector(".nimi-recovery-bar"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(recoveryView.container.firstChild).toBeNull();
    recoveryView.unmount();
  });

  it("keeps NimiGuestImportDialog intact with local draft download when pendingGuestImport is present", () => {
    setLocale("en");
    const buildDownloadSpy = vi
      .spyOn(nimiSessionController, "buildPendingGuestDraftDownload")
      .mockReturnValue({
        blob: new Blob(['{"project":{"title":"Guest Chronicle"}}'], {
          type: "application/json",
        }),
        filename: "narralume-guest-draft.narrative.json",
      });
    const createUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:guest-draft");
    const revokeUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "confirmed",
        accountLabel: "Alice",
        pendingGuestImport: {
          projectCount: 1,
          projectTitles: ["Guest Chronicle"],
          bundles: [{ id: "b1" }],
        },
      }),
    );

    render(<NimiGuestImportDialog />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Guest Chronicle")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Import into Nimi Library" }),
    ).toBeInTheDocument();
    const downloadBtn = screen.getByRole("button", {
      name: "Download Guest Draft",
    });
    fireEvent.click(downloadBtn);
    expect(buildDownloadSpy).toHaveBeenCalledTimes(1);
    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:guest-draft");
  });

  it("exposes Nimi storage posture, manual Sync to Nimi PC, and conflict resolution actions inside Settings", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "managed-web" };
    setLocale("zh-CN");

    const syncSpy = vi
      .spyOn(nimiSessionController, "requestSyncToNimiPc")
      .mockResolvedValue(true);
    const keepLocalSpy = vi
      .spyOn(nimiSessionController, "resolveConflictKeepLocal")
      .mockResolvedValue(undefined);
    const useRemoteSpy = vi
      .spyOn(nimiSessionController, "resolveConflictUseRemote")
      .mockResolvedValue(undefined);

    // Guest posture + manual sync button in Settings
    vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(
      makeLibrarySnapshot({ mode: "guest", syncState: "guest-local" }),
    );
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const guestView = render(
      <QueryClientProvider client={qc1}>
        <MemoryRouter initialEntries={["/settings"]}>
          <SettingsWorkspace />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText("本地访客草稿（未同步到 Nimi PC）")).toBeInTheDocument();
    const syncBtn = screen.getByRole("button", { name: "同步到 Nimi PC" });
    fireEvent.click(syncBtn);
    await waitFor(() => expect(syncBtn).toBeEnabled());
    expect(syncSpy).toHaveBeenCalledTimes(1);
    guestView.unmount();

    // Conflict posture + explicit resolution actions in Settings
    vi.spyOn(nimiSessionController, "getSnapshot").mockReturnValue(
      makeLibrarySnapshot({
        mode: "nimi-account",
        syncState: "conflict",
        accountLabel: "Alice",
        dirty: true,
      }),
    );
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const conflictView = render(
      <QueryClientProvider client={qc2}>
        <MemoryRouter initialEntries={["/settings"]}>
          <SettingsWorkspace />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Nimi PC 托管书库 · Alice")).toBeInTheDocument();
    const keepLocalBtn = screen.getByRole("button", { name: "保留本机修改" });
    const useRemoteBtn = screen.getByRole("button", { name: "采用 Nimi PC 版本" });
    fireEvent.click(keepLocalBtn);
    await waitFor(() => expect(useRemoteBtn).toBeEnabled());
    fireEvent.click(useRemoteBtn);
    await waitFor(() => expect(useRemoteBtn).toBeEnabled());
    expect(keepLocalSpy).toHaveBeenCalledTimes(1);
    expect(useRemoteSpy).toHaveBeenCalledTimes(1);
    conflictView.unmount();
  });
});
