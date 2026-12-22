import type { NimiAppScope } from "@nimiplatform/app-shell";
import {
  isNimiStorageAlreadyExistsError,
  isNimiStorageConflictError,
  isNimiStorageNotFoundError,
  type NimiLocalAppAssetRecord,
  type NimiLocalAppAssetsClient,
} from "@nimiplatform/sdk/app";

import type { KernelLibrarySummary } from "../kernel/nimi-bridge-protocol";

export const DURABLE_MANIFEST_PATH = "narralume/v1/manifest.json";
export const DURABLE_SNAPSHOT_PREFIX = "narralume/v1/snapshots/";
export const DURABLE_CONFLICT_PREFIX = "narralume/v1/conflicts/";
export const DURABLE_META_STORAGE_PATH = "narralume-library-meta.json";
const MAX_RETAINED_SNAPSHOTS = 3;
const ASSET_WRITE_CHUNK_BYTES = 512 * 1024;

export interface NarraLumeDurableManifest {
  readonly format: "narralume.durable-library/v1";
  readonly revision: number;
  readonly updatedAt: string;
  readonly clientId: string;
  readonly migration: number;
  readonly snapshot: {
    readonly relativePath: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  };
  readonly summary: KernelLibrarySummary;
  readonly previousSnapshotPath?: string | null;
}

type RuntimeStorageClient = NimiAppScope["client"]["storage"];

export interface DurableStorageSurface {
  readonly readJson: RuntimeStorageClient["readJson"];
  readonly writeJson: RuntimeStorageClient["writeJson"];
  readonly assets: Pick<
    NimiLocalAppAssetsClient,
    "stat" | "list" | "write" | "read" | "remove"
  >;
}

export interface HydratedLibraryResult {
  readonly found: boolean;
  readonly manifest: NarraLumeDurableManifest | null;
  readonly manifestSha256: string | null;
  readonly dbBytes: Uint8Array | null;
}

export interface DurableConflictSnapshotEntry {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly updatedAt: string;
}

export interface DurableCommitConflict {
  readonly status: "conflict";
  readonly expectedSha256: string | null;
  readonly remoteManifest: NarraLumeDurableManifest | null;
  readonly remoteManifestSha256: string | null;
  readonly localConflictSnapshotPath: string;
  readonly message: string;
}

export interface DurableCommitConfirmed {
  readonly status: "confirmed";
  readonly manifest: NarraLumeDurableManifest;
  readonly manifestSha256: string;
  readonly snapshotRecord: NimiLocalAppAssetRecord;
}

export type DurableCommitResult =
  | DurableCommitConfirmed
  | DurableCommitConflict;

/**
 * Computes canonical `sha256:<64 hex>` matching `@nimiplatform/sdk` asset
 * integrity metadata.
 */
export async function computePrefixedSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `sha256:${hex}`;
}

export async function readAssetBytes(
  assets: Pick<NimiLocalAppAssetsClient, "read">,
  relativePath: string,
): Promise<{ asset: NimiLocalAppAssetRecord; bytes: Uint8Array }> {
  const result = await assets.read({ relativePath });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of result.body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { asset: result.asset, bytes: merged };
}

function asChunkedStream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      if (bytes.byteLength === 0) {
        return;
      }
      for (
        let offset = 0;
        offset < bytes.byteLength;
        offset += ASSET_WRITE_CHUNK_BYTES
      ) {
        const end = Math.min(bytes.byteLength, offset + ASSET_WRITE_CHUNK_BYTES);
        yield bytes.subarray(offset, end);
      }
    },
  };
}

function normalizeErrorText(error: unknown): {
  status: number | null;
  codeNorm: string;
  textNorm: string;
} | null {
  if (!error || typeof error !== "object") return null;
  const record = error as {
    code?: unknown;
    reasonCode?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : null;
  const codeNorm = `${String(record.code ?? "")} ${String(record.reasonCode ?? "")}`
    .toLowerCase()
    .replace(/-/gu, "_");
  const textNorm = `${codeNorm} ${String(record.message ?? "")
    .toLowerCase()
    .replace(/[-_]/gu, " ")}`;
  return { status, codeNorm, textNorm };
}

export function isNotFoundError(error: unknown): boolean {
  if (isNimiStorageNotFoundError(error)) return true;
  const info = normalizeErrorText(error);
  if (!info) return false;
  return (
    info.status === 404 ||
    info.codeNorm.includes("not_found") ||
    info.codeNorm.includes("enoent") ||
    info.textNorm.includes("not found") ||
    info.textNorm.includes("enoent") ||
    info.textNorm.includes("missing")
  );
}

export function isConflictError(error: unknown): boolean {
  if (
    isNimiStorageConflictError(error) ||
    isNimiStorageAlreadyExistsError(error)
  ) {
    return true;
  }
  const info = normalizeErrorText(error);
  if (!info) return false;
  return (
    info.status === 409 ||
    info.status === 412 ||
    info.codeNorm.includes("conflict") ||
    info.codeNorm.includes("precondition") ||
    info.codeNorm.includes("already_exists") ||
    info.codeNorm.includes("sha256") ||
    info.codeNorm.includes("etag") ||
    info.codeNorm.includes("mismatch") ||
    info.textNorm.includes("conflict") ||
    info.textNorm.includes("precondition") ||
    info.textNorm.includes("already exists") ||
    info.textNorm.includes("sha256") ||
    info.textNorm.includes("mismatch")
  );
}

function parseManifestBytes(bytes: Uint8Array): NarraLumeDurableManifest {
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as { format?: unknown }).format !== "narralume.durable-library/v1"
  ) {
    throw new Error("Invalid NarraLume durable manifest format");
  }
  const manifest = parsed as NarraLumeDurableManifest;
  if (
    typeof manifest.revision !== "number" ||
    !Number.isInteger(manifest.revision) ||
    manifest.revision < 1 ||
    !manifest.snapshot ||
    typeof manifest.snapshot.relativePath !== "string" ||
    typeof manifest.snapshot.sha256 !== "string"
  ) {
    throw new Error("Corrupted NarraLume durable manifest metadata");
  }
  return manifest;
}

/**
 * Reads and verifies the latest confirmed durable SQLite snapshot from Nimi
 * Runtime `assets`. Fails closed if manifest or snapshot integrity mismatches.
 */
export async function hydrateDurableLibrary(
  storage: DurableStorageSurface,
): Promise<HydratedLibraryResult> {
  let manifestRead: { asset: NimiLocalAppAssetRecord; bytes: Uint8Array };
  try {
    manifestRead = await readAssetBytes(storage.assets, DURABLE_MANIFEST_PATH);
  } catch (error) {
    if (isNotFoundError(error)) {
      return {
        found: false,
        manifest: null,
        manifestSha256: null,
        dbBytes: null,
      };
    }
    throw error;
  }

  const manifest = parseManifestBytes(manifestRead.bytes);
  const snapshotRead = await readAssetBytes(
    storage.assets,
    manifest.snapshot.relativePath,
  );
  const actualSha = await computePrefixedSha256(snapshotRead.bytes);
  if (actualSha !== manifest.snapshot.sha256) {
    throw new Error(
      `Durable snapshot integrity mismatch for ${manifest.snapshot.relativePath}: expected ${manifest.snapshot.sha256}, got ${actualSha}`,
    );
  }
  return {
    found: true,
    manifest,
    manifestSha256: manifestRead.asset.sha256,
    dbBytes: snapshotRead.bytes,
  };
}

/**
 * Publishes a WAL-checkpointed, credential-scrubbed SQLite snapshot to Nimi
 * Runtime `assets` and atomically advances `narralume/v1/manifest.json` using
 * conditional `expectedSha256` replacement.
 *
 * - Supports >256 KiB chapters and >16 MiB multi-book databases via chunked
 *   binary asset streaming.
 * - On `expectedSha256` conflict, NEVER overwrites remote changes; preserves
 *   local snapshot under `narralume/v1/conflicts/` and returns both states so
 *   the author can resolve explicitly.
 */
export async function commitDurableSnapshot(
  storage: DurableStorageSurface,
  input: {
    readonly dbBytes: Uint8Array;
    readonly summary: KernelLibrarySummary;
    readonly previousRevision: number;
    readonly expectedManifestSha256: string | null;
    readonly previousSnapshotPath: string | null;
    readonly clientId: string;
    readonly now?: string;
  },
): Promise<DurableCommitResult> {
  const now = input.now ?? new Date().toISOString();
  const nextRevision = input.previousRevision + 1;
  const dbSha256 = await computePrefixedSha256(input.dbBytes);
  const shortHash = dbSha256.slice("sha256:".length, "sha256:".length + 12);
  const paddedRev = String(nextRevision).padStart(6, "0");
  const stamp = now.replace(/[^0-9]/gu, "").slice(0, 14);
  const snapshotPath = `${DURABLE_SNAPSHOT_PREFIX}rev-${paddedRev}-${stamp}-${shortHash}.sqlite`;

  const snapshotRecord = await storage.assets.write({
    relativePath: snapshotPath,
    body:
      input.dbBytes.byteLength > ASSET_WRITE_CHUNK_BYTES
        ? asChunkedStream(input.dbBytes)
        : input.dbBytes,
    mediaType: "application/octet-stream",
    // Content-addressed by revision + timestamp + sha256 prefix: idempotent same-second
    // retry after a transient manifest failure must not fail with ALREADY_EXISTS.
    overwrite: true,
  });

  if (
    snapshotRecord.sha256 !== dbSha256 ||
    snapshotRecord.sizeBytes !== input.dbBytes.byteLength
  ) {
    throw new Error(
      `Snapshot write verification failed: expected ${dbSha256} (${input.dbBytes.byteLength} B), got ${snapshotRecord.sha256} (${snapshotRecord.sizeBytes} B)`,
    );
  }

  const manifest: NarraLumeDurableManifest = {
    format: "narralume.durable-library/v1",
    revision: nextRevision,
    updatedAt: now,
    clientId: input.clientId,
    migration: input.summary.migration,
    snapshot: {
      relativePath: snapshotPath,
      sha256: dbSha256,
      sizeBytes: input.dbBytes.byteLength,
    },
    summary: input.summary,
    previousSnapshotPath: input.previousSnapshotPath,
  };
  const manifestBytes = new TextEncoder().encode(
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  try {
    // CRITICAL SDK contract: `expectedSha256` MUST NOT be combined with `overwrite`.
    const manifestRecord =
      input.expectedManifestSha256 !== null
        ? await storage.assets.write({
            relativePath: DURABLE_MANIFEST_PATH,
            body: manifestBytes,
            mediaType: "application/json",
            expectedSha256: input.expectedManifestSha256,
          })
        : await storage.assets.write({
            relativePath: DURABLE_MANIFEST_PATH,
            body: manifestBytes,
            mediaType: "application/json",
            overwrite: false,
          });

    // Lightweight JSON metadata mirror in Runtime storage (always < 2 KiB).
    try {
      await storage.writeJson(DURABLE_META_STORAGE_PATH, {
        format: manifest.format,
        revision: manifest.revision,
        updatedAt: manifest.updatedAt,
        manifestSha256: manifestRecord.sha256,
        snapshotPath: manifest.snapshot.relativePath,
        snapshotSha256: manifest.snapshot.sha256,
        sizeBytes: manifest.snapshot.sizeBytes,
        projectCount: manifest.summary.projectCount,
      });
    } catch {
      // Manifest in assets is the atomic source of truth; mirror write is best-effort.
    }

    // Best-effort pruning of superseded snapshots beyond MAX_RETAINED_SNAPSHOTS.
    void pruneOldSnapshots(storage.assets, snapshotPath).catch(() => undefined);

    return {
      status: "confirmed",
      manifest,
      manifestSha256: manifestRecord.sha256,
      snapshotRecord,
    };
  } catch (error) {
    if (!isConflictError(error)) {
      throw error;
    }

    // Conflict detected! Preserve the local snapshot under conflicts/ so neither
    // the remote version nor the author's local changes are ever lost.
    const conflictPath = `${DURABLE_CONFLICT_PREFIX}conflict-${stamp}-${shortHash}.sqlite`;
    try {
      await storage.assets.write({
        relativePath: conflictPath,
        body:
          input.dbBytes.byteLength > ASSET_WRITE_CHUNK_BYTES
            ? asChunkedStream(input.dbBytes)
            : input.dbBytes,
        mediaType: "application/octet-stream",
        overwrite: true,
      });
    } catch {
      // Keep original snapshotPath intact if writing conflict copy fails.
    }

    let remoteManifest: NarraLumeDurableManifest | null = null;
    let remoteManifestSha256: string | null = null;
    try {
      const remoteRead = await readAssetBytes(
        storage.assets,
        DURABLE_MANIFEST_PATH,
      );
      remoteManifest = parseManifestBytes(remoteRead.bytes);
      remoteManifestSha256 = remoteRead.asset.sha256;
    } catch {
      // Remote read failure still surfaces explicit conflict state.
    }

    return {
      status: "conflict",
      expectedSha256: input.expectedManifestSha256,
      remoteManifest,
      remoteManifestSha256,
      localConflictSnapshotPath: conflictPath,
      message:
        "Another session updated your Nimi PC library before this save completed. Both versions have been preserved.",
    };
  }
}

/**
 * Lists preserved conflict copies stored under `narralume/v1/conflicts/`,
 * sorted newest-first so both conflicting versions remain retrievable.
 */
export async function listConflictSnapshots(
  storage: DurableStorageSurface,
): Promise<DurableConflictSnapshotEntry[]> {
  try {
    const listing = await storage.assets.list({
      prefix: DURABLE_CONFLICT_PREFIX,
      pageSize: 100,
    });
    return [...listing.assets]
      .sort((left, right) => right.relativePath.localeCompare(left.relativePath))
      .map((entry) => ({
        relativePath: entry.relativePath,
        sizeBytes: entry.sizeBytes,
        sha256: entry.sha256,
        updatedAt: entry.updatedAt,
      }));
  } catch (error) {
    if (isNotFoundError(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * Copies the superseded remote snapshot into `narralume/v1/conflicts/` before
 * resolving a conflict in favor of the local copy, ensuring the remote version
 * remains retrievable even after future snapshot pruning.
 */
export async function preserveRemoteConflictCopy(
  storage: DurableStorageSurface,
  remoteManifest: NarraLumeDurableManifest,
  now = new Date().toISOString(),
): Promise<string> {
  const remoteRead = await readAssetBytes(
    storage.assets,
    remoteManifest.snapshot.relativePath,
  );
  const actualSha = await computePrefixedSha256(remoteRead.bytes);
  if (actualSha !== remoteManifest.snapshot.sha256) {
    throw new Error(
      `Remote conflict snapshot integrity mismatch for ${remoteManifest.snapshot.relativePath}: expected ${remoteManifest.snapshot.sha256}, got ${actualSha}`,
    );
  }
  const shortHash = actualSha.slice("sha256:".length, "sha256:".length + 12);
  const paddedRev = String(remoteManifest.revision).padStart(6, "0");
  const stamp = now.replace(/[^0-9]/gu, "").slice(0, 14);
  const preservedPath = `${DURABLE_CONFLICT_PREFIX}remote-rev-${paddedRev}-${stamp}-${shortHash}.sqlite`;
  await storage.assets.write({
    relativePath: preservedPath,
    body:
      remoteRead.bytes.byteLength > ASSET_WRITE_CHUNK_BYTES
        ? asChunkedStream(remoteRead.bytes)
        : remoteRead.bytes,
    mediaType: "application/octet-stream",
    overwrite: true,
  });
  return preservedPath;
}

async function pruneOldSnapshots(
  assets: Pick<NimiLocalAppAssetsClient, "list" | "remove">,
  keepPath: string,
): Promise<void> {
  const listing = await assets.list({
    prefix: DURABLE_SNAPSHOT_PREFIX,
    pageSize: 100,
  });
  const sorted = [...listing.assets].sort((left, right) =>
    right.relativePath.localeCompare(left.relativePath),
  );
  const toDelete = sorted
    .slice(MAX_RETAINED_SNAPSHOTS)
    .filter((entry) => entry.relativePath !== keepPath);
  for (const entry of toDelete) {
    await assets.remove(entry.relativePath);
  }
}
