// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NimiAppScope, NimiShellElement } from "@nimiplatform/app-shell";

import {
  commitDurableSnapshot,
  computePrefixedSha256,
  DURABLE_MANIFEST_PATH,
  hydrateDurableLibrary,
  isConflictError,
  isNotFoundError,
  type DurableStorageSurface,
} from "../src/nimi/durable-persistence";
import type { KernelLibrarySummary } from "../src/kernel/nimi-bridge-protocol";

interface AssetEntry {
  bytes: Uint8Array;
  sha256: string;
  contentType?: string;
}

function notFoundError(path: string): Error {
  const err = new Error(`APP_STORAGE_ENTRY_NOT_FOUND: ${path}`);
  (err as { reasonCode?: string }).reasonCode = "APP_STORAGE_ENTRY_NOT_FOUND";
  return err;
}

/**
 * In-memory Runtime `scope.client.storage` + `assets` test double enforcing
 * the exact real SDK invariants (`APP_STORAGE_ENTRY_NOT_FOUND` throws on
 * missing `stat`/`read`/`readJson`, `expectedSha256` format, mutual exclusion
 * with `overwrite`, conditional replace conflict, and AsyncIterable chunking).
 */
class InMemoryRuntimeStorage implements DurableStorageSurface {
  readonly jsonStore = new Map<string, unknown>();
  readonly assetsStore = new Map<string, AssetEntry>();
  readonly writeCalls: Array<{
    path: string;
    overwrite?: boolean;
    expectedSha256?: string;
    sizeBytes: number;
  }> = [];

  async readJson<T = unknown>(key: string): Promise<T> {
    if (!this.jsonStore.has(key)) throw notFoundError(key);
    return this.jsonStore.get(key) as T;
  }

  async writeJson(key: string, value: unknown): Promise<void> {
    this.jsonStore.set(key, value);
  }

  readonly assets = {
    stat: async (relativePath: string) => {
      const entry = this.assetsStore.get(relativePath);
      if (!entry) throw notFoundError(relativePath);
      const now = new Date().toISOString();
      return {
        relativePath,
        sizeBytes: entry.bytes.byteLength,
        sha256: entry.sha256,
        createdAt: now,
        updatedAt: now,
        ...(entry.contentType ? { mediaType: entry.contentType } : {}),
      };
    },
    read: async (input: { relativePath: string }) => {
      const entry = this.assetsStore.get(input.relativePath);
      if (!entry) throw notFoundError(input.relativePath);
      const bytes = entry.bytes;
      const chunkSize = 1024 * 1024;
      const now = new Date().toISOString();
      async function* body() {
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          yield bytes.subarray(
            offset,
            Math.min(offset + chunkSize, bytes.byteLength),
          );
        }
      }
      return {
        body: body(),
        range: {
          offset: 0,
          length: bytes.byteLength,
          totalSize: bytes.byteLength,
        },
        asset: {
          relativePath: input.relativePath,
          sizeBytes: bytes.byteLength,
          sha256: entry.sha256,
          createdAt: now,
          updatedAt: now,
          ...(entry.contentType ? { mediaType: entry.contentType } : {}),
        },
      };
    },
    write: async (input: {
      relativePath: string;
      body: Uint8Array | Blob | AsyncIterable<Uint8Array>;
      mediaType?: string;
      overwrite?: boolean;
      expectedSha256?: string;
    }) => {
      // Exact SDK contract from local-app-runtime-platform-assets.ts
      if (input.overwrite && input.expectedSha256) {
        const err = new Error(
          "SDK_LOCAL_APP_ASSET_INPUT_INVALID: expectedSha256 cannot be combined with overwrite",
        );
        (err as { reasonCode?: string }).reasonCode =
          "SDK_LOCAL_APP_ASSET_INPUT_INVALID";
        throw err;
      }
      if (
        input.expectedSha256 &&
        !/^sha256:[0-9a-f]{64}$/.test(input.expectedSha256)
      ) {
        throw new Error("SDK_LOCAL_APP_ASSET_INPUT_INVALID: invalid sha256");
      }

      const existing = this.assetsStore.get(input.relativePath);
      if (input.expectedSha256) {
        if (!existing || existing.sha256 !== input.expectedSha256) {
          const err = new Error("CONFLICT: expectedSha256 mismatch");
          (err as { reasonCode?: string }).reasonCode = "CONFLICT";
          throw err;
        }
      } else if (existing && !input.overwrite) {
        const err = new Error("ALREADY_EXISTS");
        (err as { reasonCode?: string }).reasonCode = "ALREADY_EXISTS";
        throw err;
      }

      let bytes: Uint8Array;
      if (ArrayBuffer.isView(input.body)) {
        bytes = new Uint8Array(
          input.body.buffer,
          input.body.byteOffset,
          input.body.byteLength,
        ).slice();
      } else if (typeof Blob !== "undefined" && input.body instanceof Blob) {
        bytes = new Uint8Array(await input.body.arrayBuffer());
      } else {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of input.body as AsyncIterable<Uint8Array>) {
          const copy = new Uint8Array(
            chunk.buffer,
            chunk.byteOffset,
            chunk.byteLength,
          ).slice();
          chunks.push(copy);
          total += copy.byteLength;
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      const sha256 = await computePrefixedSha256(bytes);
      const now = new Date().toISOString();
      this.assetsStore.set(input.relativePath, {
        bytes,
        sha256,
        ...(input.mediaType ? { contentType: input.mediaType } : {}),
      });
      this.writeCalls.push({
        path: input.relativePath,
        ...(input.overwrite !== undefined ? { overwrite: input.overwrite } : {}),
        ...(input.expectedSha256 !== undefined
          ? { expectedSha256: input.expectedSha256 }
          : {}),
        sizeBytes: bytes.byteLength,
      });
      return {
        relativePath: input.relativePath,
        sizeBytes: bytes.byteLength,
        sha256,
        createdAt: now,
        updatedAt: now,
        ...(input.mediaType ? { mediaType: input.mediaType } : {}),
      };
    },
    list: async (input: { prefix: string }) => {
      const prefix = input.prefix;
      const now = new Date().toISOString();
      return {
        assets: [...this.assetsStore.entries()]
          .filter(([path]) => path.startsWith(prefix))
          .map(([relativePath, entry]) => ({
            relativePath,
            sizeBytes: entry.bytes.byteLength,
            sha256: entry.sha256,
            createdAt: now,
            updatedAt: now,
          })),
        nextCursor: "",
      };
    },
    remove: async (relativePath: string) => {
      const removed = this.assetsStore.delete(relativePath);
      return { removed };
    },
  };
}

const SAMPLE_SUMMARY: KernelLibrarySummary = {
  migration: 38,
  projectCount: 3,
  projectTitles: ["霜夜录", "灯下记", "远航志"],
  documentCount: 48,
  versionCount: 120,
  annotationCount: 19,
  openSuggestionCount: 4,
  interruptedRunCount: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown })
    .__NIMI_APP_SHELL_BOOTSTRAP__;
});

describe("Nimi durable persistence (Runtime assets + expectedSha256 atomic manifest)", () => {
  it("persists and hydrates >16 MiB multi-book SQLite snapshots cleanly with chunked streaming and SHA-256 verification", async () => {
    const storage = new InMemoryRuntimeStorage();
    // 17 MiB > 16 MiB Runtime kv/storage partition limit, and > 256 KiB single-key JSON limit!
    const largeDbBytes = new Uint8Array(17 * 1024 * 1024);
    for (let i = 0; i < largeDbBytes.length; i += 4096) {
      largeDbBytes[i] = (i / 4096) % 251;
    }
    // Tag SQLite magic header + tail sentinel
    largeDbBytes.set(new TextEncoder().encode("SQLite format 3\0"), 0);
    largeDbBytes[largeDbBytes.length - 1] = 0x5a;

    const committed = await commitDurableSnapshot(storage, {
      dbBytes: largeDbBytes,
      summary: SAMPLE_SUMMARY,
      previousRevision: 0,
      expectedManifestSha256: null,
      previousSnapshotPath: null,
      clientId: "client-a",
    });

    expect(committed.status).toBe("confirmed");
    if (committed.status !== "confirmed") throw new Error("expected confirmed");
    expect(committed.manifest.revision).toBe(1);
    expect(committed.manifest.snapshot.sizeBytes).toBe(largeDbBytes.byteLength);

    // Lightweight JSON metadata mirror stays tiny (< 4 KiB) even with >16 MiB SQLite asset!
    const metaJson = JSON.stringify(
      storage.jsonStore.get("narralume-library-meta.json"),
    );
    expect(metaJson.length).toBeLessThan(4096);

    const hydrated = await hydrateDurableLibrary(storage);
    expect(hydrated.found).toBe(true);
    expect(hydrated.manifest?.revision).toBe(1);
    expect(hydrated.manifestSha256).toBe(committed.manifestSha256);
    expect(hydrated.dbBytes?.byteLength).toBe(largeDbBytes.byteLength);
    expect(hydrated.dbBytes?.[0]).toBe("S".charCodeAt(0));
    expect(hydrated.dbBytes?.[largeDbBytes.length - 1]).toBe(0x5a);
  });

  it("uses expectedSha256 without overwrite on subsequent commits and preserves both copies on conflict", async () => {
    const storage = new InMemoryRuntimeStorage();
    const rev1Bytes = new TextEncoder().encode("SQLite rev 1 payload");
    const rev2RemoteBytes = new TextEncoder().encode("SQLite rev 2 remote payload");
    const rev2LocalBytes = new TextEncoder().encode("SQLite rev 2 local conflicting payload");

    const first = await commitDurableSnapshot(storage, {
      dbBytes: rev1Bytes,
      summary: SAMPLE_SUMMARY,
      previousRevision: 0,
      expectedManifestSha256: null,
      previousSnapshotPath: null,
      clientId: "device-a",
    });
    expect(first.status).toBe("confirmed");
    if (first.status !== "confirmed") throw new Error("expected rev1");

    // Device B commits revision 2 cleanly using expectedSha256 (NO overwrite!)
    const remoteCommit = await commitDurableSnapshot(storage, {
      dbBytes: rev2RemoteBytes,
      summary: SAMPLE_SUMMARY,
      previousRevision: 1,
      expectedManifestSha256: first.manifestSha256,
      previousSnapshotPath: first.manifest.snapshot.relativePath,
      clientId: "device-b",
    });
    expect(remoteCommit.status).toBe("confirmed");
    if (remoteCommit.status !== "confirmed") throw new Error("expected rev2");

    // Verify manifest write used expectedSha256 WITHOUT overwrite!
    const rev2ManifestWrite = storage.writeCalls.find(
      (call) =>
        call.path === DURABLE_MANIFEST_PATH &&
        call.expectedSha256 === first.manifestSha256,
    );
    expect(rev2ManifestWrite).toBeDefined();
    expect(rev2ManifestWrite?.overwrite).toBeUndefined();

    // Device A tries to commit with stale expectedManifestSha256 -> conflict!
    const conflict = await commitDurableSnapshot(storage, {
      dbBytes: rev2LocalBytes,
      summary: SAMPLE_SUMMARY,
      previousRevision: 1,
      expectedManifestSha256: first.manifestSha256,
      previousSnapshotPath: first.manifest.snapshot.relativePath,
      clientId: "device-a",
    });
    expect(conflict.status).toBe("conflict");
    if (conflict.status !== "conflict") throw new Error("expected conflict");

    // Both copies are preserved!
    expect(conflict.localConflictSnapshotPath).toMatch(/^narralume\/v1\/conflicts\//);
    expect(storage.assetsStore.has(conflict.localConflictSnapshotPath)).toBe(true);
    expect(conflict.remoteManifest?.revision).toBe(2);

    // Remote manifest remains intact!
    const hydrated = await hydrateDurableLibrary(storage);
    expect(hydrated.manifest?.revision).toBe(2);
    expect(new TextDecoder().decode(hydrated.dbBytes!)).toBe(
      "SQLite rev 2 remote payload",
    );
  });

  it("retries cleanly within the same second after a snapshot upload succeeds and the manifest write transiently fails", async () => {
    const storage = new InMemoryRuntimeStorage();
    const payload = new TextEncoder().encode("SQLite retry payload");
    const fixedNow = "2026-12-18T04:20:00.000Z";

    // Fail the FIRST manifest write with a transient transport error after snapshot blob uploads
    const originalWrite = storage.assets.write;
    let manifestAttempts = 0;
    const writeSpy = vi
      .spyOn(storage.assets, "write")
      .mockImplementation(async (input) => {
        if (input.relativePath === DURABLE_MANIFEST_PATH) {
          manifestAttempts += 1;
          if (manifestAttempts === 1) {
            throw new Error("TRANSIENT_TUNNEL_TIMEOUT");
          }
        }
        return originalWrite(input);
      });

    await expect(
      commitDurableSnapshot(storage, {
        dbBytes: payload,
        summary: SAMPLE_SUMMARY,
        previousRevision: 0,
        expectedManifestSha256: null,
        previousSnapshotPath: null,
        clientId: "device-a",
        now: fixedNow,
      }),
    ).rejects.toThrow("TRANSIENT_TUNNEL_TIMEOUT");

    // Same-second retry with identical timestamp + bytes must succeed without ALREADY_EXISTS!
    const retried = await commitDurableSnapshot(storage, {
      dbBytes: payload,
      summary: SAMPLE_SUMMARY,
      previousRevision: 0,
      expectedManifestSha256: null,
      previousSnapshotPath: null,
      clientId: "device-a",
      now: fixedNow,
    });
    expect(retried.status).toBe("confirmed");
    expect(writeSpy).toHaveBeenCalled();

    // Manifest write still strictly used overwrite: false (never blind overwrite!)
    const manifestWrite = storage.writeCalls.find(
      (call) => call.path === DURABLE_MANIFEST_PATH,
    );
    expect(manifestWrite?.overwrite).toBe(false);
  });

  it("handles hyphenated Electron Runtime BridgeError codes (not-found, already-exists, precondition-failed) without false errors", async () => {
    const bridgeError = (code: string) => {
      const err = new Error(code);
      err.name = "BridgeError";
      (err as { code?: string; reasonCode?: string }).code = code;
      (err as { code?: string; reasonCode?: string }).reasonCode = code;
      return err;
    };

    expect(isNotFoundError(bridgeError("not-found"))).toBe(true);
    expect(isNotFoundError(bridgeError("entry-not-found"))).toBe(true);
    expect(isNotFoundError(bridgeError("permission-denied"))).toBe(false);
    expect(isNotFoundError(new Error("TRANSIENT_TUNNEL_TIMEOUT"))).toBe(false);

    expect(isConflictError(bridgeError("already-exists"))).toBe(true);
    expect(isConflictError(bridgeError("precondition-failed"))).toBe(true);
    expect(isConflictError(bridgeError("sha256-mismatch"))).toBe(true);
    expect(isConflictError(new Error("TRANSIENT_TUNNEL_TIMEOUT"))).toBe(false);

    // Cold-boot hydrate on a fresh account where Electron Runtime throws hyphenated `not-found`
    const freshStorage = new InMemoryRuntimeStorage();
    vi.spyOn(freshStorage.assets, "read").mockRejectedValueOnce(
      bridgeError("not-found"),
    );
    const hydrated = await hydrateDurableLibrary(freshStorage);
    expect(hydrated).toEqual({
      found: false,
      manifest: null,
      manifestSha256: null,
      dbBytes: null,
    });

    // Commit conflict when Electron Runtime throws hyphenated `precondition-failed` or `already-exists`
    const conflictStorage = new InMemoryRuntimeStorage();
    const first = await commitDurableSnapshot(conflictStorage, {
      dbBytes: new TextEncoder().encode("SQLite rev 1"),
      summary: SAMPLE_SUMMARY,
      previousRevision: 0,
      expectedManifestSha256: null,
      previousSnapshotPath: null,
      clientId: "device-a",
    });
    expect(first.status).toBe("confirmed");
    if (first.status !== "confirmed") throw new Error("expected rev1");

    const origWrite = conflictStorage.assets.write;
    for (const code of ["precondition-failed", "already-exists"]) {
      vi.spyOn(conflictStorage.assets, "write").mockImplementationOnce(
        async (input) => origWrite(input),
      );
      vi.spyOn(conflictStorage.assets, "write").mockImplementationOnce(
        async () => {
          throw bridgeError(code);
        },
      );
      const result = await commitDurableSnapshot(conflictStorage, {
        dbBytes: new TextEncoder().encode(`SQLite local ${code}`),
        summary: SAMPLE_SUMMARY,
        previousRevision: 1,
        expectedManifestSha256: first.manifestSha256,
        previousSnapshotPath: first.manifest.snapshot.relativePath,
        clientId: "device-b",
      });
      expect(result.status).toBe("conflict");
      if (result.status === "conflict") {
        expect(conflictStorage.assetsStore.has(result.localConflictSnapshotPath)).toBe(true);
        expect(result.remoteManifest?.revision).toBe(1);
      }
    }
  });
});

describe("NimiSessionController guest-preview isolation, explicit import & sign-out/revocation purge", () => {
  it("opens passively in guest-local without login popup, prompts explicitly for guest drafts on connect, and wipes OPFS on sign-out/revocation", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "web" };

    const kernelClient = await import("../src/kernel/kernel-client");
    const envMod = await import("../src/nimi/env");
    const {
      GUEST_OPFS_POOL_NAME,
      NimiSessionController,
      accountPoolNameForViewKey,
    } = await import("../src/nimi/session-controller");

    const configuredSessions: Array<{ poolName: string; initialBytes?: Uint8Array | null }> = [];
    const shutdownCalls: Array<{ wipePool: boolean; reason: string }> = [];
    const importedBundles: unknown[] = [];

    vi.spyOn(kernelClient, "configureKernelSession").mockImplementation((cfg) => {
      configuredSessions.push({
        poolName: cfg.poolName,
        ...(cfg.initialBytes !== undefined ? { initialBytes: cfg.initialBytes } : {}),
      });
    });
    vi.spyOn(kernelClient, "getActiveKernelSessionConfig").mockImplementation(() => {
      const last = configuredSessions[configuredSessions.length - 1];
      return last
        ? { nimiMode: true, poolName: last.poolName, filename: "test.sqlite" }
        : null;
    });
    vi.spyOn(kernelClient, "bootKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "getKernelLibrarySummary").mockResolvedValue({
      ...SAMPLE_SUMMARY,
      projectCount: 1,
      projectTitles: ["访客本地长篇草稿"],
    });
    vi.spyOn(kernelClient, "exportGuestProjectBundles").mockResolvedValue([
      { schemaVersion: 1, project: { id: "guest-p1", title: "访客本地长篇草稿" } },
    ]);
    vi.spyOn(kernelClient, "importBundlesIntoActiveKernel").mockImplementation(
      async (bundles) => {
        importedBundles.push(...bundles);
        return ["imported-p1"];
      },
    );
    vi.spyOn(kernelClient, "exportCheckpointedKernelDb").mockResolvedValue({
      bytes: new TextEncoder().encode("SQLite checkpointed bytes"),
      checkpoint: { busy: 0, log: 0, checkpointed: 0 },
      summary: SAMPLE_SUMMARY,
    });
    vi.spyOn(kernelClient, "shutdownAndResetKernel").mockImplementation(async (opts) => {
      shutdownCalls.push({ wipePool: opts.wipePool, reason: opts.reason });
    });
    const abortSpy = vi
      .spyOn(kernelClient, "abortKernelModelCalls")
      .mockImplementation(() => undefined);
    vi.spyOn(kernelClient, "updateWorkerSlotStatus").mockImplementation(
      () => undefined,
    );

    const openCenterSpy = vi.fn();
    const requireRuntimeSpy = vi.fn();
    envMod.setRequireRuntimeOverride(requireRuntimeSpy);

    const listeners = new Map<string, Set<(event: CustomEvent) => void>>();
    const mockShell = {
      scope: null as NimiAppScope | null,
      snapshot: {
        identity: { status: "signed-out", user: null },
        view: null as { viewKey: string; scope: NimiAppScope | null } | null,
        revoked: false,
      },
      getSlotState: () => null,
      openCenter: openCenterSpy,
      addEventListener: (type: string, fn: (event: CustomEvent) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      dispatch: (type: string, detail: unknown) => {
        for (const fn of listeners.get(type) ?? []) {
          fn(new CustomEvent(type, { detail }));
        }
      },
    };

    const controller = new NimiSessionController();
    const resetSpy = vi.fn();
    controller.setOnLibraryReset(resetSpy);

    // Attach shell directly (simulating passive waitForNimiShell resolving while signed out)
    (controller as unknown as { attachShell: (s: NimiShellElement) => void }).attachShell(
      mockShell as unknown as NimiShellElement,
    );

    // Passive startup MUST stay in guest mode and NEVER pop login!
    expect(controller.getSnapshot().mode).toBe("guest");
    expect(controller.getSnapshot().syncState).toBe("guest-local");
    expect(openCenterSpy).not.toHaveBeenCalled();
    expect(requireRuntimeSpy).not.toHaveBeenCalled();

    // Seed that guest pool is active
    configuredSessions.push({ poolName: GUEST_OPFS_POOL_NAME });

    // Now user signs in & connects Nimi PC
    const runtimeStorage = new InMemoryRuntimeStorage();
    const scopeAbort = new AbortController();
    const scope1 = {
      appId: "narralume.studio",
      viewKey: "account-alice",
      signal: scopeAbort.signal,
      client: { storage: runtimeStorage },
    } as unknown as NimiAppScope;
    mockShell.scope = scope1;
    mockShell.snapshot = {
      identity: { status: "signed-in", user: { displayName: "Alice" } as never },
      view: { viewKey: "account-alice", scope: scope1 },
      revoked: false,
    };
    mockShell.dispatch("nimi:scope-change", { scope: scope1 });

    // Wait for async transition queue
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;

    const expectedPool = await accountPoolNameForViewKey("account-alice");
    expect(expectedPool).not.toBe(GUEST_OPFS_POOL_NAME);
    expect(controller.getSnapshot().mode).toBe("nimi-account");
    expect(controller.getSnapshot().accountLabel).toBe("Alice");
    // CRITICAL: Guest drafts are NEVER silently merged — explicit prompt is shown!
    expect(importedBundles).toHaveLength(0);
    expect(controller.getSnapshot().pendingGuestImport?.projectCount).toBe(1);
    expect(controller.getSnapshot().pendingGuestImport?.projectTitles).toEqual([
      "访客本地长篇草稿",
    ]);

    // User clicks "Import into Nimi Library"
    await controller.importPendingGuestDrafts();
    expect(importedBundles).toHaveLength(1);
    expect(controller.getSnapshot().pendingGuestImport).toBeNull();
    expect(controller.getSnapshot().syncState).toBe("confirmed");
    expect(controller.getSnapshot().revision).toBe(1);

    // Transient Web disconnect (`nimi:disconnected({ retained: true })` IMMEDIATELY followed by
    // `nimi:scope-change({ scope: null, viewKey, retained: true, reason: 'transient-disconnect' })`):
    // MUST preserve the account working copy as `dirty-offline` and MUST NOT wipe OPFS!
    mockShell.scope = null;
    mockShell.snapshot = {
      identity: { status: "signed-in", user: { displayName: "Alice" } as never },
      view: { viewKey: "account-alice", scope: null },
      revoked: false,
    };
    mockShell.dispatch("nimi:disconnected", { manual: false, retained: true });
    mockShell.dispatch("nimi:scope-change", {
      scope: null,
      viewKey: "account-alice",
      retained: true,
      reason: "transient-disconnect",
    });
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
    expect(controller.getSnapshot().mode).toBe("nimi-account");
    expect(controller.getSnapshot().syncState).toBe("dirty-offline");
    expect(shutdownCalls.some((call) => call.wipePool === true)).toBe(false);

    // Revocation event MUST abort AI calls, wipe account OPFS pool, and reset cache!
    window.localStorage.setItem("narralume:assistant-conversation:p1", "conv-secret");
    mockShell.scope = null;
    mockShell.snapshot = {
      identity: { status: "signed-out", user: null },
      view: null,
      revoked: true,
    };
    mockShell.dispatch("nimi:revoked", {});
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;

    expect(abortSpy).toHaveBeenCalled();
    expect(shutdownCalls.some((call) => call.wipePool === true)).toBe(true);
    expect(
      window.localStorage.getItem("narralume:assistant-conversation:p1"),
    ).toBeNull();
    expect(controller.getSnapshot().mode).toBe("guest");
    expect(resetSpy).toHaveBeenCalled();

    envMod.setRequireRuntimeOverride(null);
  });

  it("hydrates an already-connected account on late-mounted <nimi-shell> and when requestSyncToNimiPc() resolves in guest mode", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "web" };

    const kernelClient = await import("../src/kernel/kernel-client");
    const envMod = await import("../src/nimi/env");
    const {
      GUEST_OPFS_POOL_NAME,
      NimiSessionController,
      accountPoolNameForViewKey,
    } = await import("../src/nimi/session-controller");

    const configuredPools: string[] = [];
    vi.spyOn(kernelClient, "configureKernelSession").mockImplementation((cfg) => {
      configuredPools.push(cfg.poolName);
    });
    vi.spyOn(kernelClient, "getActiveKernelSessionConfig").mockReturnValue({
      nimiMode: true,
      poolName: GUEST_OPFS_POOL_NAME,
      filename: "narralume-guest.sqlite",
    });
    vi.spyOn(kernelClient, "bootKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "getKernelLibrarySummary").mockResolvedValue({
      ...SAMPLE_SUMMARY,
      projectCount: 0,
      projectTitles: [],
    });
    vi.spyOn(kernelClient, "exportCheckpointedKernelDb").mockResolvedValue({
      bytes: new TextEncoder().encode("SQLite empty synced bytes"),
      checkpoint: { busy: 0, log: 0, checkpointed: 0 },
      summary: SAMPLE_SUMMARY,
    });
    vi.spyOn(kernelClient, "shutdownAndResetKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "updateWorkerSlotStatus").mockImplementation(
      () => undefined,
    );

    const runtimeStorage = new InMemoryRuntimeStorage();
    const scope = {
      appId: "narralume.studio",
      viewKey: "account-late",
      signal: new AbortController().signal,
      client: { storage: runtimeStorage },
    } as unknown as NimiAppScope;

    envMod.setRequireRuntimeOverride(async () => ({
      ok: true,
      scope,
    }));

    // A grant alone cannot identify the admitted library when the shell is missing.
    const controller = new NimiSessionController();
    expect(controller.getSnapshot().mode).toBe("guest");
    expect(await controller.requestSyncToNimiPc()).toBe(false);
    expect(controller.getSnapshot().mode).toBe("guest");
    expect(configuredPools).toEqual([]);
    const shellEl = document.createElement("nimi-shell");
    const snapshot = {
      identity: { status: "signed-in", viewKey: "identity-1", user: null },
      runtime: { status: "connected", scope },
      view: null as { viewKey: string; scope: NimiAppScope } | null,
      revoked: false,
    };
    Object.assign(shellEl, { ready: true, scope, snapshot, getSlotState: () => null });
    document.body.appendChild(shellEl);
    try {
      expect(await controller.requestSyncToNimiPc()).toBe(false);
      expect(controller.getSnapshot().mode).toBe("guest");
      snapshot.view = { viewKey: "web-late", scope };
      const synced = await controller.requestSyncToNimiPc("Sync to Nimi PC");
      expect(synced).toBe(true);
      expect(controller.getSnapshot().mode).toBe("nimi-account");
      expect(controller.getSnapshot().accountLabel).toBe("Nimi PC");
      expect(controller.getSnapshot().syncState).toBe("confirmed");
      expect(configuredPools).toContain(await accountPoolNameForViewKey("web-late"));

      snapshot.view = null;
      snapshot.revoked = true;
      shellEl.dispatchEvent(new CustomEvent("nimi:state-change", { detail: { snapshot } }));
      expect(await controller.requestSyncToNimiPc()).toBe(false);
      expect(controller.getSnapshot().mode).toBe("guest");
    } finally {
      shellEl.remove();
    }

    // Also verify late-mounted <nimi-shell> resolving after startup race with an active scope hydrates immediately
    const lateController = new NimiSessionController();
    const lateShell = {
      scope,
      snapshot: {
        identity: { status: "signed-in", user: { displayName: "LateShellUser" } as never },
        view: { viewKey: "account-late", scope },
        revoked: false,
      },
      getSlotState: () => null,
      addEventListener: vi.fn(),
    } as unknown as NimiShellElement;
    await lateController.handleLateShellAttach(lateShell);
    expect(lateController.getSnapshot().mode).toBe("nimi-account");
    expect(lateController.getSnapshot().accountLabel).toBe("LateShellUser");
    expect(lateController.getSnapshot().syncState).toBe("confirmed");

    envMod.setRequireRuntimeOverride(null);
  });

  it("boots and reloads an authenticated account through start() + preBootBarrier without deadlocking concurrent kernelRequest/bootKernel calls", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "managed-web" };

    const kernelClient = await import("../src/kernel/kernel-client");
    const { NimiSessionController, accountPoolNameForViewKey } = await import(
      "../src/nimi/session-controller"
    );

    const originalWorker = globalThis.Worker;
    const spawnedInits: Array<{
      poolName: string;
      initialBytesLen: number;
    }> = [];

    class FakeWorker {
      private readonly listeners = new Map<
        string,
        Set<(e: MessageEvent) => void>
      >();
      addEventListener(type: string, listener: (e: MessageEvent) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(listener);
      }
      removeEventListener(type: string, listener: (e: MessageEvent) => void) {
        this.listeners.get(type)?.delete(listener);
      }
      postMessage(data: unknown) {
        if (!data || typeof data !== "object") return;
        const msg = data as {
          type?: string;
          id?: string;
          poolName?: string;
          initialBytes?: Uint8Array | null;
        };
        if (msg.type === "init") {
          spawnedInits.push({
            poolName: msg.poolName ?? "",
            initialBytesLen: msg.initialBytes?.byteLength ?? 0,
          });
          queueMicrotask(() => {
            for (const fn of this.listeners.get("message") ?? []) {
              fn({ data: { type: "ready" } } as MessageEvent);
            }
          });
        } else if (msg.type === "request" && msg.id) {
          queueMicrotask(() => {
            for (const fn of this.listeners.get("message") ?? []) {
              fn({
                data: {
                  type: "response",
                  id: msg.id,
                  ok: true,
                  status: 200,
                  headers: {},
                  body: { projects: [{ id: "p-rev3", title: "盐钟" }] },
                },
              } as MessageEvent);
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
    const shellEl = document.createElement("nimi-shell");

    try {
      await kernelClient.shutdownAndResetKernel({
        wipePool: false,
        reason: "test setup",
      });
      kernelClient.configureKernelSession(null);

      // Seed Runtime storage with revision #3 snapshot (simulating reload after live commits)
      const runtimeStorage = new InMemoryRuntimeStorage();
      const rev3Bytes = new TextEncoder().encode("SQLite format 3\0rev3-salt-clock");
      const commit = await commitDurableSnapshot(runtimeStorage, {
        dbBytes: rev3Bytes,
        summary: { ...SAMPLE_SUMMARY, projectTitles: ["盐钟"] },
        previousRevision: 2,
        expectedManifestSha256: null,
        previousSnapshotPath: null,
        clientId: "electron-session-1",
      });
      expect(commit.status).toBe("confirmed");

      const scope = {
        appId: "narralume.studio",
        viewKey: "account-halliday",
        signal: new AbortController().signal,
        client: { storage: runtimeStorage },
      } as unknown as NimiAppScope;

      Object.assign(shellEl, {
        ready: true,
        scope,
        snapshot: {
          identity: {
            status: "signed-in",
            user: { displayName: "Halliday" },
          },
          view: { viewKey: "account-halliday", scope },
          revoked: false,
        },
        getSlotState: () => null,
      });
      document.body.appendChild(shellEl);

      const controller = new NimiSessionController();
      // 1. start() installs preBootBarrier and begins bootstrapShell -> activateAuthenticatedScope
      controller.start();
      // 2. Immediately fire a concurrent UI kernelRequest BEFORE bootstrapShell finishes!
      const concurrentProjects = kernelClient.kernelRequest({
        method: "GET",
        path: "/api/projects",
      });

      // Must resolve rapidly with ZERO deadlock (would have hung forever before the fix!)
      const response = await Promise.race([
        concurrentProjects,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("BOOT_DEADLOCK_DETECTED")), 2_000),
        ),
      ]);

      const expectedPool = await accountPoolNameForViewKey("account-halliday");
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        projects: [{ id: "p-rev3", title: "盐钟" }],
      });
      // Only ONE Worker spawned — directly with the hydrated account pool & rev #3 bytes (never guest!)
      expect(spawnedInits).toEqual([
        { poolName: expectedPool, initialBytesLen: rev3Bytes.byteLength },
      ]);
      expect(controller.getSnapshot().mode).toBe("nimi-account");
      expect(controller.getSnapshot().syncState).toBe("confirmed");
      expect(controller.getSnapshot().revision).toBe(3);
      expect(controller.getSnapshot().lastError).toBeNull();
    } finally {
      shellEl.remove();
      await kernelClient.shutdownAndResetKernel({
        wipePool: false,
        reason: "test cleanup",
      });
      kernelClient.setKernelPreBootBarrier(null);
      kernelClient.configureKernelSession(null);
      globalThis.Worker = originalWorker;
    }
  });

  it("preserves unsynced edits across transient reconnect (new connection viewKey), clears revocation on explicit signed-out, and wipes previous pool on cross-account switch", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "web" };

    const kernelClient = await import("../src/kernel/kernel-client");
    const { NimiSessionController, accountPoolNameForViewKey } = await import(
      "../src/nimi/session-controller"
    );

    const configuredPools: string[] = [];
    const shutdownCalls: Array<{ wipePool: boolean; reason: string }> = [];
    vi.spyOn(kernelClient, "configureKernelSession").mockImplementation((cfg) => {
      if (cfg) configuredPools.push(cfg.poolName);
    });
    vi.spyOn(kernelClient, "getActiveKernelSessionConfig").mockReturnValue(null);
    vi.spyOn(kernelClient, "bootKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "getKernelLibrarySummary").mockResolvedValue({
      ...SAMPLE_SUMMARY,
      projectCount: 0,
      projectTitles: [],
    });
    vi.spyOn(kernelClient, "exportCheckpointedKernelDb").mockResolvedValue({
      bytes: new TextEncoder().encode("SQLite offline edits checkpoint"),
      checkpoint: { busy: 0, log: 0, checkpointed: 0 },
      summary: SAMPLE_SUMMARY,
    });
    vi.spyOn(kernelClient, "shutdownAndResetKernel").mockImplementation(
      async (opts) => {
        shutdownCalls.push({
          wipePool: opts.wipePool,
          reason: opts.reason ?? "",
        });
      },
    );
    vi.spyOn(kernelClient, "abortKernelModelCalls").mockImplementation(
      () => undefined,
    );
    vi.spyOn(kernelClient, "updateWorkerSlotStatus").mockImplementation(
      () => undefined,
    );

    const listeners = new Map<string, Set<(event: CustomEvent) => void>>();
    const aliceStorage = new InMemoryRuntimeStorage();
    const bobStorage = new InMemoryRuntimeStorage();

    const scopeAlice1 = {
      appId: "narralume.studio",
      viewKey: "connection-1",
      signal: new AbortController().signal,
      client: { storage: aliceStorage },
    } as unknown as NimiAppScope;

    const mockShell = {
      scope: scopeAlice1 as NimiAppScope | null,
      snapshot: {
        identity: {
          status: "signed-in",
          viewKey: "identity-1",
          signal: new AbortController().signal,
          user: { displayName: "Alice", accountId: "acct-alice" },
        },
        runtime: { status: "connected", scope: scopeAlice1 },
        view: { viewKey: "web-1-1", scope: scopeAlice1 },
        busy: "none",
        issue: null,
        revoked: false,
      } as Record<string, unknown>,
      getSlotState: () => null,
      addEventListener: (type: string, fn: (event: CustomEvent) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      dispatch: (type: string, detail: unknown) => {
        for (const fn of listeners.get(type) ?? []) {
          fn(new CustomEvent(type, { detail }));
        }
      },
    };

    const controller = new NimiSessionController();
    (controller as unknown as { attachShell: (s: NimiShellElement) => void }).attachShell(
      mockShell as unknown as NimiShellElement,
    );

    // 1. Connect Alice on web view `web-1-1` with connection-1
    mockShell.dispatch("nimi:scope-change", {
      scope: scopeAlice1,
      viewKey: "web-1-1",
      retained: false,
      reason: "connected",
    });
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
    expect(controller.getSnapshot().mode).toBe("nimi-account");
    expect(controller.getSnapshot().viewKey).toBe("web-1-1");
    expect(configuredPools).toContain(await accountPoolNameForViewKey("acct-alice"));

    // 2. Transient disconnect (retained: true) -> keeps pool, marks dirty-offline
    mockShell.scope = null;
    mockShell.snapshot = {
      ...mockShell.snapshot,
      runtime: { status: "recovering" },
      view: { viewKey: "web-1-1", scope: null },
    };
    mockShell.dispatch("nimi:scope-change", {
      scope: null,
      viewKey: "web-1-1",
      retained: true,
      reason: "transient-disconnect",
    });
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
    expect(controller.getSnapshot().mode).toBe("nimi-account");
    expect(controller.getSnapshot().syncState).toBe("dirty-offline");
    expect(shutdownCalls.some((c) => c.wipePool)).toBe(false);

    // 3. Reconnect with incremented `scope.viewKey = "connection-2"` on SAME `web-1-1` (retained: true)!
    // MUST NOT wipe OPFS pool; MUST flush unsynced edits!
    const scopeAlice2 = {
      appId: "narralume.studio",
      viewKey: "connection-2",
      signal: new AbortController().signal,
      client: { storage: aliceStorage },
    } as unknown as NimiAppScope;
    mockShell.scope = scopeAlice2;
    mockShell.snapshot = {
      ...mockShell.snapshot,
      runtime: { status: "connected", scope: scopeAlice2 },
      view: { viewKey: "web-1-1", scope: scopeAlice2 },
    };
    mockShell.dispatch("nimi:scope-change", {
      scope: scopeAlice2,
      viewKey: "web-1-1",
      retained: true,
      reason: "connected",
    });
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
    expect(shutdownCalls.some((c) => c.wipePool)).toBe(false);
    expect(controller.getSnapshot().mode).toBe("nimi-account");
    expect(controller.getSnapshot().syncState).toBe("confirmed");
    expect(controller.getSnapshot().revision).toBe(1);

    // 4. Cross-account switch to Bob (`acct-bob`, `web-2-3`) -> MUST wipe Alice's pool!
    window.localStorage.setItem("narralume:assistant-conversation:alice", "secret");
    const scopeBob = {
      appId: "narralume.studio",
      viewKey: "connection-3",
      signal: new AbortController().signal,
      client: { storage: bobStorage },
    } as unknown as NimiAppScope;
    mockShell.scope = scopeBob;
    mockShell.snapshot = {
      identity: {
        status: "signed-in",
        viewKey: "identity-2",
        signal: new AbortController().signal,
        user: { displayName: "Bob", accountId: "acct-bob" },
      },
      runtime: { status: "connected", scope: scopeBob },
      view: { viewKey: "web-2-3", scope: scopeBob },
      busy: "none",
      issue: null,
      revoked: false,
    };
    mockShell.dispatch("nimi:scope-change", {
      scope: scopeBob,
      viewKey: "web-2-3",
      retained: false,
      reason: "connected",
    });
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
    expect(shutdownCalls.some((c) => c.wipePool)).toBe(true);
    expect(
      window.localStorage.getItem("narralume:assistant-conversation:alice"),
    ).toBeNull();
    expect(controller.getSnapshot().accountLabel).toBe("Bob");
    expect(configuredPools).toContain(await accountPoolNameForViewKey("acct-bob"));

    // 5. Explicit signed-out clears revocation/private state cleanly
    mockShell.scope = null;
    mockShell.snapshot = {
      identity: { status: "signed-out" },
      runtime: { status: "disconnected", reason: "signed-out" },
      view: null,
      busy: "none",
      issue: null,
      revoked: false,
    };
    mockShell.dispatch("nimi:scope-change", {
      scope: null,
      viewKey: null,
      retained: false,
      reason: "signed-out",
    });
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
    expect(controller.getSnapshot().mode).toBe("guest");
    expect(controller.getSnapshot().lastError).toBeNull();
    expect(controller.getSnapshot().viewKey).toBeNull();
  });

  it("keeps BOTH conflicting versions retrievable across conflict resolution (resolveConflictKeepLocal and resolveConflictUseRemote)", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "web" };

    const kernelClient = await import("../src/kernel/kernel-client");
    const { NimiSessionController } = await import(
      "../src/nimi/session-controller"
    );

    vi.spyOn(kernelClient, "configureKernelSession").mockImplementation(() => undefined);
    vi.spyOn(kernelClient, "getActiveKernelSessionConfig").mockReturnValue(null);
    vi.spyOn(kernelClient, "bootKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "getKernelLibrarySummary").mockResolvedValue({
      ...SAMPLE_SUMMARY,
      projectCount: 0,
      projectTitles: [],
    });
    vi.spyOn(kernelClient, "shutdownAndResetKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "updateWorkerSlotStatus").mockImplementation(() => undefined);

    const storage = new InMemoryRuntimeStorage();
    const rev1Bytes = new TextEncoder().encode("SQLite format 3\0rev1-base");
    const rev2RemoteBytes = new TextEncoder().encode("SQLite format 3\0rev2-remote-peer");
    const rev2LocalBytes = new TextEncoder().encode("SQLite format 3\0rev2-local-author");

    const rev1 = await commitDurableSnapshot(storage, {
      dbBytes: rev1Bytes,
      summary: SAMPLE_SUMMARY,
      previousRevision: 0,
      expectedManifestSha256: null,
      previousSnapshotPath: null,
      clientId: "peer-1",
    });
    expect(rev1.status).toBe("confirmed");
    if (rev1.status !== "confirmed") throw new Error("expected rev1");

    const scope = {
      appId: "narralume.studio",
      viewKey: "acct-conflict",
      signal: new AbortController().signal,
      client: { storage },
    } as unknown as NimiAppScope;

    const controller = new NimiSessionController();
    const listeners = new Map<string, Set<(event: CustomEvent) => void>>();
    const mockShell = {
      scope,
      snapshot: {
        identity: {
          status: "signed-in",
          viewKey: "identity-1",
          signal: new AbortController().signal,
          user: { displayName: "Author", accountId: "acct-conflict" },
        },
        runtime: { status: "connected", scope },
        view: { viewKey: "web-1-1", scope },
        busy: "none",
        issue: null,
        revoked: false,
      },
      getSlotState: () => null,
      addEventListener: (type: string, fn: (event: CustomEvent) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      dispatch: (type: string, detail: unknown) => {
        for (const fn of listeners.get(type) ?? []) {
          fn(new CustomEvent(type, { detail }));
        }
      },
    };
    (controller as unknown as { attachShell: (s: NimiShellElement) => void }).attachShell(
      mockShell as unknown as NimiShellElement,
    );
    mockShell.dispatch("nimi:scope-change", {
      scope,
      viewKey: "web-1-1",
      retained: false,
      reason: "connected",
    });
    await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
    expect(controller.getSnapshot().revision).toBe(1);

    // Another device advances remote to rev2
    const rev2Remote = await commitDurableSnapshot(storage, {
      dbBytes: rev2RemoteBytes,
      summary: SAMPLE_SUMMARY,
      previousRevision: 1,
      expectedManifestSha256: rev1.manifestSha256,
      previousSnapshotPath: rev1.manifest.snapshot.relativePath,
      clientId: "peer-2",
    });
    expect(rev2Remote.status).toBe("confirmed");

    // Local device flushes conflicting local edit -> conflict detected!
    vi.spyOn(kernelClient, "exportCheckpointedKernelDb").mockResolvedValue({
      bytes: rev2LocalBytes,
      checkpoint: { busy: 0, log: 0, checkpointed: 0 },
      summary: SAMPLE_SUMMARY,
    });
    await controller.flushDurableSync("local-edit");
    expect(controller.getSnapshot().syncState).toBe("conflict");
    expect(controller.getSnapshot().conflict?.localConflictSnapshotPath).toMatch(
      /^narralume\/v1\/conflicts\/conflict-/,
    );

    // Author chooses Keep Local Copy -> MUST actually commit rev3 AND preserve remote rev2 under conflicts/!
    await controller.resolveConflictKeepLocal();
    expect(controller.getSnapshot().syncState).toBe("confirmed");
    expect(controller.getSnapshot().conflict).toBeNull();
    expect(controller.getSnapshot().revision).toBe(3);

    // Active manifest now holds local author's copy
    const activeAfterKeep = await hydrateDurableLibrary(storage);
    expect(new TextDecoder().decode(activeAfterKeep.dbBytes!)).toBe(
      "SQLite format 3\0rev2-local-author",
    );

    // BOTH conflicting snapshots exist in conflictSnapshots and are downloadable!
    const preserved = controller.getSnapshot().conflictSnapshots;
    const localBackup = preserved.find((e) =>
      e.relativePath.includes("/conflict-"),
    );
    const remoteBackup = preserved.find((e) =>
      e.relativePath.includes("/remote-rev-000002-"),
    );
    expect(localBackup).toBeDefined();
    expect(remoteBackup).toBeDefined();

    const downloadedLocal = await controller.downloadConflictSnapshot(
      localBackup!.relativePath,
    );
    const downloadedRemote = await controller.downloadConflictSnapshot(
      remoteBackup!.relativePath,
    );
    expect(new TextDecoder().decode(downloadedLocal.bytes)).toBe(
      "SQLite format 3\0rev2-local-author",
    );
    expect(new TextDecoder().decode(downloadedRemote.bytes)).toBe(
      "SQLite format 3\0rev2-remote-peer",
    );
  });

  it("serializes delayed sync receipts against newer local edits without clearing dirty or causing self-conflict, and ignores late receipts after account switch or late-mount revocation", async () => {
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__ =
      { appId: "narralume.studio", carrier: "web" };

    const kernelClient = await import("../src/kernel/kernel-client");
    const { NimiSessionController } = await import(
      "../src/nimi/session-controller"
    );

    let dirtyCallback: ((event: { mutationSeq: number; reason: string }) => void) | null = null;
    vi.spyOn(kernelClient, "onKernelDbDirty").mockImplementation((cb) => {
      dirtyCallback = cb;
      return () => {
        dirtyCallback = null;
      };
    });
    vi.spyOn(kernelClient, "onKernelStartupRecovery").mockImplementation(() => () => {});
    vi.spyOn(kernelClient, "setKernelPreBootBarrier").mockImplementation(() => {});
    vi.spyOn(kernelClient, "configureKernelSession").mockImplementation(() => {});
    vi.spyOn(kernelClient, "getActiveKernelSessionConfig").mockReturnValue(null);
    vi.spyOn(kernelClient, "bootKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "getKernelLibrarySummary").mockResolvedValue({
      ...SAMPLE_SUMMARY,
      projectCount: 0,
      projectTitles: [],
    });
    vi.spyOn(kernelClient, "shutdownAndResetKernel").mockResolvedValue(undefined);
    vi.spyOn(kernelClient, "abortKernelModelCalls").mockImplementation(() => {});
    vi.spyOn(kernelClient, "updateWorkerSlotStatus").mockImplementation(() => {});

    let currentDbPayload = "SQLite format 3\0edit-1";
    vi.spyOn(kernelClient, "exportCheckpointedKernelDb").mockImplementation(async () => ({
      bytes: new TextEncoder().encode(currentDbPayload),
      checkpoint: { busy: 0, log: 0, checkpointed: 0 },
      summary: SAMPLE_SUMMARY,
    }));

    const aliceStorage = new InMemoryRuntimeStorage();
    const origWrite = aliceStorage.assets.write;
    let releaseFirstManifestWrite!: () => void;
    let firstManifestWriteEntered!: () => void;
    const firstManifestEnteredPromise = new Promise<void>((resolve) => {
      firstManifestWriteEntered = resolve;
    });
    let manifestWriteCount = 0;
    let activeManifestWrites = 0;
    let maxConcurrentManifestWrites = 0;

    vi.spyOn(aliceStorage.assets, "write").mockImplementation(async (input) => {
      if (input.relativePath === DURABLE_MANIFEST_PATH) {
        manifestWriteCount += 1;
        activeManifestWrites += 1;
        maxConcurrentManifestWrites = Math.max(
          maxConcurrentManifestWrites,
          activeManifestWrites,
        );
        try {
          if (manifestWriteCount === 1) {
            firstManifestWriteEntered();
            await new Promise<void>((resolve) => {
              releaseFirstManifestWrite = resolve;
            });
          }
          return await origWrite(input);
        } finally {
          activeManifestWrites -= 1;
        }
      }
      return origWrite(input);
    });

    const scopeAlice = {
      appId: "narralume.studio",
      viewKey: "connection-1",
      signal: new AbortController().signal,
      client: { storage: aliceStorage },
    } as unknown as NimiAppScope;

    const shellEl = document.createElement("nimi-shell");
    const listeners = new Map<string, Set<(event: CustomEvent) => void>>();
    const mockShell = Object.assign(shellEl, {
      ready: true,
      scope: scopeAlice as NimiAppScope | null,
      snapshot: {
        identity: {
          status: "signed-in",
          viewKey: "identity-alice",
          signal: new AbortController().signal,
          user: { displayName: "Alice", accountId: "acct-alice" },
        },
        runtime: { status: "connected", scope: scopeAlice },
        view: { viewKey: "web-alice", scope: scopeAlice },
        busy: "none",
        issue: null,
        revoked: false,
      } as Record<string, unknown>,
      getSlotState: () => null,
      addEventListener: (type: string, fn: (event: CustomEvent) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      dispatch: (type: string, detail: unknown) => {
        for (const fn of listeners.get(type) ?? []) {
          fn(new CustomEvent(type, { detail }));
        }
      },
    });
    document.body.appendChild(shellEl);

    try {
      const controller = new NimiSessionController();
      const observedStates: Array<{
        revision: number;
        syncState: string;
        dirty: boolean;
      }> = [];
      controller.subscribe((s) => {
        observedStates.push({
          revision: s.revision,
          syncState: s.syncState,
          dirty: s.dirty,
        });
      });

      controller.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
      expect(controller.getSnapshot().mode).toBe("nimi-account");
      expect(dirtyCallback).not.toBeNull();

      // 1. Edit #1 triggers durable sync (in flight and delayed at manifest write)
      dirtyCallback!({ mutationSeq: 1, reason: "edit-1" });
      await firstManifestEnteredPromise;

      // 2. While Edit #1 is in flight, Edit #2 mutates local DB + manual sync is requested!
      currentDbPayload = "SQLite format 3\0edit-2-newer";
      dirtyCallback!({ mutationSeq: 2, reason: "edit-2" });
      const manualFlush = controller.flushDurableSync("manual-sync");

      // Release delayed Edit #1 receipt
      releaseFirstManifestWrite();
      await manualFlush;

      // Single-flight guarantee: never two manifest commits racing concurrently!
      expect(maxConcurrentManifestWrites).toBe(1);
      // Delayed rev-1 receipt MUST NOT report `confirmed` / `dirty: false` while edit-2 was pending!
      const rev1Confirmed = observedStates.find(
        (s) => s.revision === 1 && s.syncState === "confirmed",
      );
      expect(rev1Confirmed).toBeUndefined();
      const rev1StillDirty = observedStates.find(
        (s) => s.revision === 1 && s.syncState === "syncing" && s.dirty === true,
      );
      expect(rev1StillDirty).toBeDefined();

      // Final state has committed edit-2 as rev 2 with ZERO conflict!
      expect(controller.getSnapshot().syncState).toBe("confirmed");
      expect(controller.getSnapshot().dirty).toBe(false);
      expect(controller.getSnapshot().revision).toBe(2);
      const hydratedAlice = await hydrateDurableLibrary(aliceStorage);
      expect(new TextDecoder().decode(hydratedAlice.dbBytes!)).toBe(
        "SQLite format 3\0edit-2-newer",
      );

      // 3. Stale delayed receipt after account switch MUST NOT corrupt Bob's state
      let releaseStaleAliceWrite!: () => void;
      let staleWriteStarted!: () => void;
      const staleStartedPromise = new Promise<void>((resolve) => {
        staleWriteStarted = resolve;
      });
      vi.spyOn(aliceStorage.assets, "write").mockImplementationOnce(async (input) => {
        staleWriteStarted();
        await new Promise<void>((resolve) => {
          releaseStaleAliceWrite = resolve;
        });
        return origWrite(input);
      });
      currentDbPayload = "SQLite format 3\0edit-3-alice-stale";
      dirtyCallback!({ mutationSeq: 3, reason: "edit-3" });
      await staleStartedPromise;

      // Switch to Bob while Alice's edit-3 write is still pending!
      const bobStorage = new InMemoryRuntimeStorage();
      const scopeBob = {
        appId: "narralume.studio",
        viewKey: "connection-2",
        signal: new AbortController().signal,
        client: { storage: bobStorage },
      } as unknown as NimiAppScope;
      mockShell.scope = scopeBob;
      mockShell.snapshot = {
        identity: {
          status: "signed-in",
          viewKey: "identity-bob",
          signal: new AbortController().signal,
          user: { displayName: "Bob", accountId: "acct-bob" },
        },
        runtime: { status: "connected", scope: scopeBob },
        view: { viewKey: "web-bob", scope: scopeBob },
        busy: "none",
        issue: null,
        revoked: false,
      };
      mockShell.dispatch("nimi:scope-change", {
        scope: scopeBob,
        viewKey: "web-bob",
        retained: false,
        reason: "connected",
      });
      await (controller as unknown as { transitionQueue: Promise<void> }).transitionQueue;
      expect(controller.getSnapshot().accountLabel).toBe("Bob");
      expect(controller.getSnapshot().revision).toBe(0);

      // Now Alice's stale write resolves late -> Bob's state must remain untouched!
      releaseStaleAliceWrite();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(controller.getSnapshot().accountLabel).toBe("Bob");
      expect(controller.getSnapshot().revision).toBe(0);
      expect(controller.getSnapshot().syncState).toBe("confirmed");
      expect(controller.getSnapshot().dirty).toBe(false);

      // 4. Late-mount revocation: attaching a shell already in `snapshot.revoked === true`
      // never activates an authenticated scope and reports disconnected slots.
      const revokedController = new NimiSessionController();
      const revokedShell = {
        scope: scopeBob,
        snapshot: {
          identity: { status: "signed-out" },
          runtime: { status: "unavailable" },
          view: { viewKey: "web-bob", scope: scopeBob },
          busy: "none",
          issue: { area: "runtime", message: "Revoked", reasonCode: "RUNTIME_CLIENT_NOT_ADMITTED" },
          revoked: true,
        },
        getSlotState: () => null,
        addEventListener: vi.fn(),
      } as unknown as NimiShellElement;
      await revokedController.handleLateShellAttach(revokedShell);
      expect(revokedController.getSnapshot().mode).toBe("guest");
      expect(revokedController.getSnapshot().slotStatus.connected).toBe(false);
    } finally {
      shellEl.remove();
    }
  });
});
