import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiShellElement,
} from "@nimiplatform/app-shell";

import {
  abortKernelModelCalls,
  bootKernel,
  configureKernelSession,
  exportCheckpointedKernelDb,
  exportGuestProjectBundles,
  getActiveKernelSessionConfig,
  getKernelLibrarySummary,
  importBundlesIntoActiveKernel,
  onKernelDbDirty,
  onKernelStartupRecovery,
  setKernelPreBootBarrier,
  shutdownAndResetKernel,
  updateWorkerSlotStatus,
} from "../kernel/kernel-client";
import {
  classifyNimiSlotPosture,
  EMPTY_SLOT_AVAILABILITY,
  type KernelStartupRecoverySummary,
  type NimiAiSlotId,
  type NimiSlotAvailabilitySnapshot,
} from "../kernel/nimi-bridge-protocol";
import {
  commitDurableSnapshot,
  hydrateDurableLibrary,
  type DurableCommitConflict,
  type DurableStorageSurface,
} from "./durable-persistence";
import { guardNimiRuntime, isNimiRuntimeBuild } from "./env";

export const GUEST_OPFS_POOL_NAME = "narralume-guest";
export const GUEST_OPFS_FILENAME = "narralume-guest.sqlite";
const GUEST_HAS_DRAFTS_KEY = "narralume:guest-has-drafts";
const PRIVATE_LOCAL_STORAGE_PREFIXES = [
  "narralume:assistant-conversation:",
  "narralume:tasks:",
  "narralume:task-ledger",
];

export type NimiLibraryMode = "guest" | "nimi-account";
export type NimiSyncState =
  | "guest-local"
  | "hydrating"
  | "confirmed"
  | "syncing"
  | "dirty-offline"
  | "conflict"
  | "error";

export interface PendingGuestImport {
  readonly projectCount: number;
  readonly projectTitles: readonly string[];
  readonly bundles: readonly unknown[];
}

export interface NimiLibrarySnapshot {
  readonly nimiMode: boolean;
  readonly mode: NimiLibraryMode;
  readonly syncState: NimiSyncState;
  readonly accountLabel: string | null;
  readonly viewKey: string | null;
  readonly revision: number;
  readonly lastConfirmedAt: string | null;
  readonly dirty: boolean;
  readonly lastError: string | null;
  readonly conflict: DurableCommitConflict | null;
  readonly pendingGuestImport: PendingGuestImport | null;
  readonly lastRecovery: KernelStartupRecoverySummary | null;
  readonly slotStatus: NimiSlotAvailabilitySnapshot;
}

type StateListener = (state: NimiLibrarySnapshot) => void;

export async function accountPoolNameForViewKey(
  viewKey: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(viewKey);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `narralume-acct-${hash}`;
}

export function extractSlotAvailability(
  shell: NimiShellElement | null,
): NimiSlotAvailabilitySnapshot {
  if (!shell) return EMPTY_SLOT_AVAILABILITY;
  const slotModels: Partial<
    Record<
      NimiAiSlotId,
      { modelName: string; source: string; posture: string }
    >
  > = {};
  const isReady = (slotId: NimiAiSlotId): boolean => {
    const state = shell.getSlotState(slotId);
    if (!state) return false;
    slotModels[slotId] = {
      modelName: state.modelName,
      source: state.source,
      posture: state.posture,
    };
    return classifyNimiSlotPosture(state) === "ready";
  };
  return {
    connected: Boolean(shell.scope && !shell.scope.signal.aborted),
    writingConfigured: isReady("writing"),
    planningConfigured: isReady("planning"),
    reviewConfigured: isReady("review"),
    embeddingConfigured: isReady("embedding"),
    slotModels,
  };
}

function clearPrivateLocalStorage(): void {
  if (typeof window === "undefined") return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (
        key &&
        PRIVATE_LOCAL_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors in private browsing.
  }
}

function setGuestHasDraftsFlag(hasDrafts: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (hasDrafts) {
      window.localStorage.setItem(GUEST_HAS_DRAFTS_KEY, "1");
    } else {
      window.localStorage.removeItem(GUEST_HAS_DRAFTS_KEY);
    }
  } catch {
    // Ignore storage access errors.
  }
}

function readGuestHasDraftsFlag(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(GUEST_HAS_DRAFTS_KEY) === "1";
  } catch {
    return false;
  }
}

function randomClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `client-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Coordinates the Nimi guest-preview / authenticated-account library lifecycle:
 * - Passive startup NEVER triggers Nimi login; Hosted Web opens immediately in
 *   isolated `narralume-guest` OPFS mode.
 * - On account connect: switches to an account-isolated OPFS pool hydrated from
 *   Runtime `storage.assets`; detects any non-empty guest drafts and prompts
 *   explicitly once (Import / Discard) without ever silently mixing DBs.
 * - On save, version/revision adoption, and run state transitions: confirms
 *   durable WAL-checkpointed persistence via `expectedSha256` atomic manifest.
 * - On sign-out, revocation, or account switch: aborts AI calls, closes and
 *   wipes the private working OPFS pool, and clears caches cleanly.
 */
export class NimiSessionController {
  private readonly listeners = new Set<StateListener>();
  private readonly clientId = randomClientId();
  private started = false;
  private shell: NimiShellElement | null = null;
  private activeScope: NimiAppScope | null = null;
  private activeAccountPoolName: string | null = null;
  private activeViewKey: string | null = null;
  private lastKnownManifestSha256: string | null = null;
  private lastKnownSnapshotPath: string | null = null;
  private lastConfirmedRevision = 0;
  private transitionQueue: Promise<void> = Promise.resolve();
  private syncInFlight: Promise<void> | null = null;
  private syncRequestedAgain = false;
  private onLibraryReset: (() => void) | null = null;
  private unsubDirty: (() => void) | null = null;
  private unsubRecovery: (() => void) | null = null;

  private state: NimiLibrarySnapshot = {
    nimiMode: isNimiRuntimeBuild(),
    mode: "guest",
    syncState: "guest-local",
    accountLabel: null,
    viewKey: null,
    revision: 0,
    lastConfirmedAt: null,
    dirty: false,
    lastError: null,
    conflict: null,
    pendingGuestImport: null,
    lastRecovery: null,
    slotStatus: EMPTY_SLOT_AVAILABILITY,
  };

  getSnapshot(): NimiLibrarySnapshot {
    return this.state;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setOnLibraryReset(callback: (() => void) | null): void {
    this.onLibraryReset = callback;
  }

  private updateState(patch: Partial<NimiLibrarySnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // Ignore subscriber error.
      }
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const nimiMode = isNimiRuntimeBuild();
    this.updateState({ nimiMode });
    if (!nimiMode) return;

    this.unsubDirty = onKernelDbDirty(({ reason }) => {
      if (this.state.mode === "guest") {
        setGuestHasDraftsFlag(true);
        this.updateState({ dirty: true, syncState: "guest-local" });
        return;
      }
      this.updateState({ dirty: true });
      if (!this.activeScope || this.activeScope.signal.aborted) {
        this.updateState({ syncState: "dirty-offline" });
        return;
      }
      void this.scheduleDurableSync(reason);
    });

    this.unsubRecovery = onKernelStartupRecovery((recovery) => {
      if (
        recovery.interruptedRuns > 0 ||
        recovery.pausedQueuedRuns > 0 ||
        recovery.interruptedCalls > 0 ||
        recovery.interruptedStreams > 0
      ) {
        this.updateState({ lastRecovery: recovery });
      }
    });

    let resolveBarrier: (() => void) | null = null;
    const barrier = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    setKernelPreBootBarrier(barrier);

    void this.bootstrapShell(resolveBarrier!);
  }

  private async bootstrapShell(releaseBarrier: () => void): Promise<void> {
    try {
      // Passive wait only: NEVER calls requireNimiRuntime({ silent: false }) or openCenter()!
      const shell = await Promise.race([
        waitForNimiShell({ timeoutMs: 3_000 }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
      ]);

      if (!shell) {
        // Fall back immediately to guest-local mode while continuing passive attachment.
        configureKernelSession({
          nimiMode: true,
          poolName: GUEST_OPFS_POOL_NAME,
          filename: GUEST_OPFS_FILENAME,
          slotStatus: EMPTY_SLOT_AVAILABILITY,
        });
        setKernelPreBootBarrier(null);
        releaseBarrier();
        void waitForNimiShell({ timeoutMs: 15_000 })
          .then((lateShell) => this.handleLateShellAttach(lateShell))
          .catch(() => undefined);
        return;
      }

      this.attachShell(shell);
      const initialScope = shell.scope;
      if (initialScope && !initialScope.signal.aborted) {
        await this.enqueueTransition(() =>
          this.activateAuthenticatedScope(initialScope, shell.snapshot),
        );
      } else {
        configureKernelSession({
          nimiMode: true,
          poolName: GUEST_OPFS_POOL_NAME,
          filename: GUEST_OPFS_FILENAME,
          slotStatus: extractSlotAvailability(shell),
        });
      }
    } finally {
      setKernelPreBootBarrier(null);
      releaseBarrier();
    }
  }

  async handleLateShellAttach(lateShell: NimiShellElement): Promise<void> {
    this.attachShell(lateShell);
    const lateScope = lateShell.scope;
    if (lateScope && !lateScope.signal.aborted) {
      await this.enqueueTransition(() =>
        this.activateAuthenticatedScope(lateScope, lateShell.snapshot),
      );
    }
  }

  private attachShell(shell: NimiShellElement): void {
    if (this.shell === shell) return;
    this.shell = shell;
    const syncSlots = () => {
      const slotStatus = extractSlotAvailability(shell);
      this.updateState({ slotStatus });
      updateWorkerSlotStatus(slotStatus);
    };
    syncSlots();

    shell.addEventListener("nimi:slot-change", syncSlots);
    shell.addEventListener("nimi:scope-change", (event) => {
      const nextScope = event.detail.scope;
      const retained = event.detail.retained;
      const reason = event.detail.reason;
      const snapshot = shell.snapshot;
      void this.enqueueTransition(async () => {
        syncSlots();
        if (nextScope && !nextScope.signal.aborted) {
          await this.activateAuthenticatedScope(nextScope, snapshot);
        } else {
          const forcePurge =
            reason === "signed-out" ||
            reason === "revoked" ||
            reason === "manual-disconnect" ||
            retained === false;
          await this.handleScopeCleared(snapshot, forcePurge, retained);
        }
      });
    });
    shell.addEventListener("nimi:state-change", (event) => {
      const snapshot = event.detail.snapshot;
      if (
        snapshot.pendingRevocation ||
        (snapshot.identity.status === "signed-out" && this.activeViewKey !== null)
      ) {
        void this.enqueueTransition(() =>
          this.handleScopeCleared(snapshot, true),
        );
      }
    });
    shell.addEventListener("nimi:revoked", () => {
      void this.enqueueTransition(() =>
        this.handleScopeCleared(shell.snapshot, true),
      );
    });
    shell.addEventListener("nimi:disconnected", (event) => {
      if (event.detail.manual && !event.detail.retained) {
        void this.enqueueTransition(() =>
          this.handleScopeCleared(shell.snapshot, true),
        );
      } else if (this.state.mode === "nimi-account") {
        this.activeScope = null;
        this.updateState({
          syncState: this.state.dirty ? "dirty-offline" : "dirty-offline",
        });
      }
    });
  }

  private enqueueTransition(work: () => Promise<void>): Promise<void> {
    const next = this.transitionQueue.then(work, work);
    this.transitionQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async activateAuthenticatedScope(
    scope: NimiAppScope,
    snapshot: NimiAppSessionSnapshot,
  ): Promise<void> {
    const viewKey = scope.viewKey;
    const accountLabel =
      snapshot.identity.status === "signed-in"
        ? (snapshot.identity.user?.displayName ??
          snapshot.identity.user?.handle ??
          "Nimi PC")
        : "Nimi PC";

    // Reconnecting to the SAME authenticated account (e.g. after transient disconnect).
    if (this.activeViewKey === viewKey && this.activeAccountPoolName !== null) {
      this.activeScope = scope;
      this.updateState({
        mode: "nimi-account",
        accountLabel,
        viewKey,
        lastError: null,
      });
      if (this.state.dirty || this.state.syncState === "dirty-offline") {
        await this.flushDurableSync("reconnect");
      } else {
        this.updateState({ syncState: "confirmed" });
      }
      return;
    }

    // Switching FROM a DIFFERENT authenticated account -> purge previous private OPFS pool!
    if (this.activeViewKey !== null && this.activeViewKey !== viewKey) {
      abortKernelModelCalls("Nimi account switched");
      await shutdownAndResetKernel({
        wipePool: true,
        reason: "Nimi account switched",
      });
      clearPrivateLocalStorage();
      this.resetAccountTracking();
      this.onLibraryReset?.();
    }

    // Switching FROM Guest mode -> inspect guest DB without silently mixing!
    let pendingGuestImport: PendingGuestImport | null = null;
    if (this.state.mode === "guest") {
      pendingGuestImport = await this.inspectGuestDraftsForExplicitPrompt();
      await shutdownAndResetKernel({
        wipePool: false,
        reason: "Switching from guest draft to Nimi PC account library",
      });
    }

    const accountPoolName = await accountPoolNameForViewKey(viewKey);
    this.activeScope = scope;
    this.activeViewKey = viewKey;
    this.activeAccountPoolName = accountPoolName;
    this.updateState({
      mode: "nimi-account",
      syncState: "hydrating",
      accountLabel,
      viewKey,
      lastError: null,
      conflict: null,
      pendingGuestImport,
    });

    try {
      const storage = scope.client.storage as DurableStorageSurface;
      const hydrated = await hydrateDurableLibrary(storage);
      this.lastKnownManifestSha256 = hydrated.manifestSha256;
      this.lastKnownSnapshotPath =
        hydrated.manifest?.snapshot.relativePath ?? null;
      this.lastConfirmedRevision = hydrated.manifest?.revision ?? 0;

      const accountSlotStatus = extractSlotAvailability(this.shell);
      configureKernelSession({
        nimiMode: true,
        poolName: accountPoolName,
        filename: "narralume.sqlite",
        initialBytes: hydrated.dbBytes,
        slotStatus: { ...accountSlotStatus, connected: true },
      });
      // Bypass startup preBootBarrier while bootstrapShell awaits this transition
      // so external UI requests wait until the hydrated account Worker is ready
      // without deadlocking bootKernel().
      await bootKernel({ bypassPreBootBarrier: true });
      this.onLibraryReset?.();

      this.updateState({
        syncState: hydrated.found ? "confirmed" : "confirmed",
        revision: this.lastConfirmedRevision,
        lastConfirmedAt: hydrated.manifest?.updatedAt ?? null,
        dirty: false,
        lastError: null,
      });
    } catch (error) {
      // Keep the account OPFS pool isolated from guest drafts even if remote
      // hydration fails, so local working data stays separated and retryable.
      const accountSlotStatus = extractSlotAvailability(this.shell);
      configureKernelSession({
        nimiMode: true,
        poolName: accountPoolName,
        filename: "narralume.sqlite",
        initialBytes: null,
        slotStatus: { ...accountSlotStatus, connected: true },
      });
      this.updateState({
        syncState: "error",
        lastError: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleScopeCleared(
    snapshot: NimiAppSessionSnapshot,
    forcePurgePrivateState: boolean,
    retained?: boolean,
  ): Promise<void> {
    const signedOutOrRevoked =
      forcePurgePrivateState ||
      snapshot.pendingRevocation ||
      snapshot.identity.status === "signed-out" ||
      snapshot.identity.status === "unavailable" ||
      (retained !== true && snapshot.webView === null);

    abortKernelModelCalls(
      signedOutOrRevoked
        ? "Nimi session signed out or revoked"
        : "Nimi PC disconnected",
    );
    this.activeScope = null;

    if (!signedOutOrRevoked && this.activeViewKey !== null) {
      // Transient disconnect for the same signed-in identity: preserve view and
      // mark explicitly unsynced until reconnected.
      this.updateState({ syncState: "dirty-offline" });
      return;
    }

    // Sign-out / revocation: close & purge private account working OPFS pool + caches!
    if (this.activeViewKey !== null || this.activeAccountPoolName !== null) {
      await shutdownAndResetKernel({
        wipePool: true,
        reason: "Nimi sign-out or revocation",
      });
      clearPrivateLocalStorage();
      this.resetAccountTracking();
    }

    configureKernelSession({
      nimiMode: true,
      poolName: GUEST_OPFS_POOL_NAME,
      filename: GUEST_OPFS_FILENAME,
      slotStatus: EMPTY_SLOT_AVAILABILITY,
    });
    this.updateState({
      mode: "guest",
      syncState: "guest-local",
      accountLabel: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      dirty: false,
      lastError: null,
      conflict: null,
      pendingGuestImport: null,
    });
    this.onLibraryReset?.();
  }

  private resetAccountTracking(): void {
    this.activeViewKey = null;
    this.activeAccountPoolName = null;
    this.lastKnownManifestSha256 = null;
    this.lastKnownSnapshotPath = null;
    this.lastConfirmedRevision = 0;
  }

  private async inspectGuestDraftsForExplicitPrompt(): Promise<PendingGuestImport | null> {
    const activeConfig = getActiveKernelSessionConfig();
    const guestWorkerRunning =
      activeConfig?.poolName === GUEST_OPFS_POOL_NAME;
    if (!guestWorkerRunning && !readGuestHasDraftsFlag()) {
      return null;
    }
    try {
      if (!guestWorkerRunning) {
        configureKernelSession({
          nimiMode: true,
          poolName: GUEST_OPFS_POOL_NAME,
          filename: GUEST_OPFS_FILENAME,
          slotStatus: EMPTY_SLOT_AVAILABILITY,
        });
        await bootKernel({ bypassPreBootBarrier: true });
      }
      const summary = await getKernelLibrarySummary({
        bypassPreBootBarrier: true,
      });
      if (summary.projectCount === 0) {
        setGuestHasDraftsFlag(false);
        return null;
      }
      const bundles = await exportGuestProjectBundles({
        bypassPreBootBarrier: true,
      });
      if (bundles.length === 0) {
        setGuestHasDraftsFlag(false);
        return null;
      }
      return {
        projectCount: summary.projectCount,
        projectTitles: summary.projectTitles,
        bundles,
      };
    } catch {
      return null;
    }
  }

  /** Explicit user action: Import pending guest drafts into authenticated Nimi library. */
  async importPendingGuestDrafts(): Promise<void> {
    const pending = this.state.pendingGuestImport;
    if (!pending || this.state.mode !== "nimi-account") return;
    await importBundlesIntoActiveKernel(pending.bundles);
    await this.flushDurableSync("guest-import");
    if (this.state.syncState !== "confirmed") {
      // NEVER wipe guest drafts until Runtime durable commit is confirmed!
      throw new Error(
        this.state.lastError ??
          "Guest drafts were imported into the local working copy, but durable sync to Nimi PC has not been confirmed yet. Guest pool preserved until sync succeeds.",
      );
    }
    await this.wipeGuestPoolSafely();
    this.updateState({ pendingGuestImport: null });
    this.onLibraryReset?.();
  }

  /** Explicit user action: Discard pending guest drafts without importing. */
  async discardPendingGuestDrafts(): Promise<void> {
    await this.wipeGuestPoolSafely();
    this.updateState({ pendingGuestImport: null });
  }

  dismissGuestImportPromptForNow(): void {
    this.updateState({ pendingGuestImport: null });
  }

  private async wipeGuestPoolSafely(): Promise<void> {
    setGuestHasDraftsFlag(false);
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.storage &&
        typeof navigator.storage.getDirectory === "function"
      ) {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(`.${GUEST_OPFS_POOL_NAME}`, { recursive: true });
        return;
      }
    } catch {
      // Fall through to VFS helper if entry already absent or unavailable.
    }
    try {
      const { wipeOpfsSahpool } = await import(
        "@narralume/persistence/browser"
      );
      await wipeOpfsSahpool(GUEST_OPFS_POOL_NAME);
    } catch {
      // If OPFS is unavailable (e.g. jsdom unit test), flag reset is sufficient.
    }
  }

  /** Explicit user action: "Sync to Nimi PC" button (opens Nimi Center if guest/disconnected). */
  async requestSyncToNimiPc(feature = "Sync to Nimi PC"): Promise<boolean> {
    const result = await guardNimiRuntime({
      feature,
      action: "storage",
    });
    if (!result.ok) {
      return false;
    }
    const needsAccountActivation =
      this.state.mode !== "nimi-account" ||
      this.activeViewKey !== result.scope.viewKey;
    if (needsAccountActivation) {
      const shell = this.shell ?? getNimiShell();
      if (shell && !this.shell) {
        this.attachShell(shell);
      }
      const snapshot =
        shell?.snapshot ??
        ({
          identity: { status: "signed-in", user: null },
          webView: { viewKey: result.scope.viewKey, scope: result.scope },
          pendingRevocation: false,
        } as unknown as NimiAppSessionSnapshot);
      await this.enqueueTransition(() =>
        this.activateAuthenticatedScope(result.scope, snapshot),
      );
      if (this.state.pendingGuestImport !== null) {
        // Explicit guest-draft import dialog is now presented; do not auto-overwrite remote.
        return this.state.syncState === "confirmed";
      }
      if (this.state.syncState === "confirmed" && !this.state.dirty) {
        return true;
      }
    } else {
      this.activeScope = result.scope;
    }
    await this.flushDurableSync("manual-sync");
    return this.state.syncState === "confirmed";
  }

  async resolveConflictKeepLocal(): Promise<void> {
    const conflict = this.state.conflict;
    if (!conflict || !this.activeScope) return;
    this.lastKnownManifestSha256 = conflict.remoteManifestSha256;
    this.lastConfirmedRevision = Math.max(
      this.lastConfirmedRevision,
      conflict.remoteManifest?.revision ?? 0,
    );
    this.lastKnownSnapshotPath =
      conflict.remoteManifest?.snapshot.relativePath ?? null;
    this.updateState({ conflict: null });
    await this.flushDurableSync("conflict-keep-local");
  }

  async resolveConflictUseRemote(): Promise<void> {
    const scope = this.activeScope;
    if (!scope || !this.activeAccountPoolName) return;
    await this.enqueueTransition(async () => {
      this.updateState({ syncState: "hydrating", conflict: null, lastError: null });
      await shutdownAndResetKernel({
        wipePool: false,
        reason: "Hydrating remote Nimi PC version",
      });
      const storage = scope.client.storage as DurableStorageSurface;
      const hydrated = await hydrateDurableLibrary(storage);
      this.lastKnownManifestSha256 = hydrated.manifestSha256;
      this.lastKnownSnapshotPath =
        hydrated.manifest?.snapshot.relativePath ?? null;
      this.lastConfirmedRevision = hydrated.manifest?.revision ?? 0;
      const accountSlotStatus = extractSlotAvailability(this.shell);
      configureKernelSession({
        nimiMode: true,
        poolName: this.activeAccountPoolName!,
        filename: "narralume.sqlite",
        initialBytes: hydrated.dbBytes,
        slotStatus: { ...accountSlotStatus, connected: true },
      });
      await bootKernel();
      this.onLibraryReset?.();
      this.updateState({
        syncState: "confirmed",
        revision: this.lastConfirmedRevision,
        lastConfirmedAt: hydrated.manifest?.updatedAt ?? null,
        dirty: false,
      });
    });
  }

  private scheduleDurableSync(reason: string): Promise<void> {
    if (this.syncInFlight) {
      this.syncRequestedAgain = true;
      return this.syncInFlight;
    }
    this.syncInFlight = this.flushDurableSync(reason).finally(() => {
      this.syncInFlight = null;
      if (this.syncRequestedAgain && this.state.syncState !== "conflict") {
        this.syncRequestedAgain = false;
        void this.scheduleDurableSync("coalesced");
      }
    });
    return this.syncInFlight;
  }

  async flushDurableSync(reason: string): Promise<void> {
    void reason;
    if (this.state.mode !== "nimi-account") return;
    const scope = this.activeScope;
    if (!scope || scope.signal.aborted) {
      this.updateState({ syncState: "dirty-offline" });
      return;
    }
    if (this.state.syncState === "conflict") return;

    this.updateState({ syncState: "syncing", lastError: null });
    try {
      const exported = await exportCheckpointedKernelDb();
      if (!this.activeScope || this.activeScope.signal.aborted) {
        this.updateState({ syncState: "dirty-offline" });
        return;
      }
      const storage = this.activeScope.client.storage as DurableStorageSurface;
      const commit = await commitDurableSnapshot(storage, {
        dbBytes: exported.bytes,
        summary: exported.summary,
        previousRevision: this.lastConfirmedRevision,
        expectedManifestSha256: this.lastKnownManifestSha256,
        previousSnapshotPath: this.lastKnownSnapshotPath,
        clientId: this.clientId,
      });
      if (commit.status === "conflict") {
        this.updateState({
          syncState: "conflict",
          conflict: commit,
          lastError: commit.message,
        });
        return;
      }
      this.lastKnownManifestSha256 = commit.manifestSha256;
      this.lastKnownSnapshotPath = commit.manifest.snapshot.relativePath;
      this.lastConfirmedRevision = commit.manifest.revision;
      this.updateState({
        syncState: "confirmed",
        revision: commit.manifest.revision,
        lastConfirmedAt: commit.manifest.updatedAt,
        dirty: false,
        conflict: null,
        lastError: null,
      });
    } catch (error) {
      const offline = !this.activeScope || this.activeScope.signal.aborted;
      this.updateState({
        syncState: offline ? "dirty-offline" : "error",
        lastError: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export const nimiSessionController = new NimiSessionController();
