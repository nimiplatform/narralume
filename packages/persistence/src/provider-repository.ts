import type { NarrativeDatabase } from "./database.js";

export type WireApi = "openai-chat" | "openai-responses" | "anthropic-messages";

export interface StoredProvider {
  id: string;
  name: string;
  wireApi: WireApi;
  baseUrl: string;
  endpoint: string | null;
  /** Raw API key, or an indirect reference of the form `env:NAME`. */
  credentialRef: string;
  anthropicVersion: string | null;
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  requestStartTimeoutMs: number | null;
  streamIdleTimeoutMs: number | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** StoredProvider with the credential masked for API responses. */
export type PublicProvider = Omit<StoredProvider, "credentialRef"> & {
  credentialRef: string;
};

export type ResolvedCredential =
  | { ok: true; apiKey: string }
  | { ok: false; reason: "missing_env"; name: string }
  | { ok: false; reason: "empty" };

export class ConfigurationVersionConflictError extends Error {
  constructor(
    readonly entity: "provider" | "model",
    readonly id: string,
  ) {
    super(`${entity} ${id} was updated elsewhere; refresh and try again`);
    this.name = "ConfigurationVersionConflictError";
  }
}

interface ProviderRow {
  id: string;
  name: string;
  wire_api: WireApi;
  base_url: string;
  endpoint: string | null;
  credential_ref: string;
  anthropic_version: string | null;
  headers_json: string | null;
  query_params_json: string | null;
  request_start_timeout_ms: number | null;
  stream_idle_timeout_ms: number | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export class SqliteProviderRepository {
  constructor(private readonly database: NarrativeDatabase) {}

  upsert(provider: StoredProvider): StoredProvider {
    this.database.raw
      .prepare(
        `
        INSERT INTO providers(
          id, name, wire_api, base_url, endpoint, credential_ref,
          anthropic_version, headers_json, query_params_json,
          request_start_timeout_ms, stream_idle_timeout_ms,
          enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          wire_api = excluded.wire_api,
          base_url = excluded.base_url,
          endpoint = excluded.endpoint,
          credential_ref = excluded.credential_ref,
          anthropic_version = excluded.anthropic_version,
          headers_json = excluded.headers_json,
          query_params_json = excluded.query_params_json,
          request_start_timeout_ms = excluded.request_start_timeout_ms,
          stream_idle_timeout_ms = excluded.stream_idle_timeout_ms,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        provider.id,
        provider.name,
        provider.wireApi,
        provider.baseUrl,
        provider.endpoint,
        provider.credentialRef,
        provider.anthropicVersion,
        JSON.stringify(provider.headers),
        JSON.stringify(provider.queryParams),
        provider.requestStartTimeoutMs,
        provider.streamIdleTimeoutMs,
        provider.enabled ? 1 : 0,
        provider.createdAt,
        provider.updatedAt,
      );
    return provider;
  }

  update(provider: StoredProvider, expectedUpdatedAt: string): StoredProvider {
    const result = this.database.raw
      .prepare(
        `UPDATE providers SET name = ?, wire_api = ?, base_url = ?, endpoint = ?,
           credential_ref = ?, anthropic_version = ?, headers_json = ?,
           query_params_json = ?, request_start_timeout_ms = ?,
           stream_idle_timeout_ms = ?, enabled = ?, updated_at = ?
         WHERE id = ? AND updated_at = ?`,
      )
      .run(
        provider.name,
        provider.wireApi,
        provider.baseUrl,
        provider.endpoint,
        provider.credentialRef,
        provider.anthropicVersion,
        JSON.stringify(provider.headers),
        JSON.stringify(provider.queryParams),
        provider.requestStartTimeoutMs,
        provider.streamIdleTimeoutMs,
        provider.enabled ? 1 : 0,
        provider.updatedAt,
        provider.id,
        expectedUpdatedAt,
      );
    if (result.changes !== 1) {
      throw new ConfigurationVersionConflictError("provider", provider.id);
    }
    return this.get(provider.id)!;
  }

  get(id: string): StoredProvider | null {
    const row = this.database.raw
      .prepare("SELECT * FROM providers WHERE id = ?")
      .get(id) as ProviderRow | undefined;
    return row ? mapProvider(row) : null;
  }

  list(enabledOnly = false): StoredProvider[] {
    const rows = this.database.raw
      .prepare(
        enabledOnly
          ? "SELECT * FROM providers WHERE enabled = 1 ORDER BY name"
          : "SELECT * FROM providers ORDER BY name",
      )
      .all() as unknown as ProviderRow[];
    return rows.map(mapProvider);
  }

  delete(id: string): boolean {
    return (
      this.database.raw.prepare("DELETE FROM providers WHERE id = ?").run(id)
        .changes === 1
    );
  }
}

/**
 * Resolves the effective API key for a provider without ever throwing.
 * `env:NAME` refs are read from the injected environment; anything else is
 * a raw key.
 */
export function resolveCredential(
  provider: Pick<StoredProvider, "credentialRef">,
  environment: Readonly<Record<string, string | undefined>>,
): ResolvedCredential {
  const ref = provider.credentialRef;
  if (ref.startsWith("env:")) {
    const name = ref.slice("env:".length);
    const value = environment[name];
    if (value === undefined) return { ok: false, reason: "missing_env", name };
    if (value.length === 0) return { ok: false, reason: "empty" };
    return { ok: true, apiKey: value };
  }
  if (ref.length === 0) return { ok: false, reason: "empty" };
  return { ok: true, apiKey: ref };
}

/**
 * Masks the credential for API responses. `env:NAME` refs are not secret and
 * are returned as-is; raw keys become `••••` + last 4 chars, or are fully
 * masked when shorter than 8 characters.
 */
export function publicProvider(provider: StoredProvider): PublicProvider {
  return {
    ...provider,
    credentialRef: maskCredential(provider.credentialRef),
    headers: maskStringRecord(provider.headers),
    queryParams: maskStringRecord(provider.queryParams),
  };
}

function maskCredential(ref: string): string {
  if (ref.startsWith("env:")) return ref;
  return maskSecret(ref);
}

function maskStringRecord(
  values: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, maskSecret(value)]),
  );
}

function maskSecret(value: string): string {
  if (value.length < 8) return "••••••••";
  return `••••${value.slice(-4)}`;
}

export const NIMI_RUNTIME_PROVIDER_ID = "nimi-runtime";
export const NIMI_RUNTIME_CREDENTIAL_SENTINEL = "nimi:slot";

export interface CredentialSanitizationSummary {
  deletedProviders: number;
  scrubbedProviders: number;
}

/**
 * Strips all upstream third-party provider credentials/headers/queryParams from
 * the SQLite database before durable persistence or export in Nimi mode.
 *
 * - Unreferenced non-Nimi providers (and their models/assignments) are deleted.
 * - Any historical non-Nimi provider still referenced by `llm_calls` or
 *   `model_assignment_snapshots` has its credential_ref, base_url, endpoint,
 *   headers_json, and query_params_json redacted and disabled.
 * - The synthetic `nimi-runtime` provider (when preserved) carries only the
 *   non-secret sentinel `nimi:slot` and empty headers/queryParams.
 */
export function sanitizeDatabaseCredentials(
  database: NarrativeDatabase,
  options: { preserveNimiRuntime?: boolean } = {},
): CredentialSanitizationSummary {
  const preserveNimiRuntime = options.preserveNimiRuntime ?? true;
  return database.transaction(() => {
    let deletedProviders = 0;
    let scrubbedProviders = 0;

    const providers = database.raw
      .prepare("SELECT id, credential_ref, headers_json, query_params_json FROM providers")
      .all() as unknown as Array<{
      id: string;
      credential_ref: string;
      headers_json: string | null;
      query_params_json: string | null;
    }>;

    for (const provider of providers) {
      if (preserveNimiRuntime && provider.id === NIMI_RUNTIME_PROVIDER_ID) {
        if (
          provider.credential_ref !== NIMI_RUNTIME_CREDENTIAL_SENTINEL ||
          (provider.headers_json !== null && provider.headers_json !== "{}") ||
          (provider.query_params_json !== null &&
            provider.query_params_json !== "{}")
        ) {
          database.raw
            .prepare(
              `UPDATE providers
               SET credential_ref = ?, headers_json = '{}', query_params_json = '{}'
               WHERE id = ?`,
            )
            .run(NIMI_RUNTIME_CREDENTIAL_SENTINEL, provider.id);
          scrubbedProviders += 1;
        }
        continue;
      }

      const referenced = database.raw
        .prepare(
          `SELECT 1 AS present FROM models m
           WHERE m.provider_id = ?
             AND (
               EXISTS (SELECT 1 FROM llm_calls c WHERE c.model_id = m.id)
               OR EXISTS (SELECT 1 FROM model_assignment_snapshots s WHERE s.model_id = m.id)
             )
           LIMIT 1`,
        )
        .get(provider.id) as { present: number } | undefined;

      // Always drop assignments pointing to non-Nimi providers so ON DELETE RESTRICT
      // cannot block provider cleanup and stale third-party models cannot be selected.
      database.raw
        .prepare(
          `DELETE FROM model_assignments
           WHERE model_id IN (SELECT id FROM models WHERE provider_id = ?)`,
        )
        .run(provider.id);

      if (!referenced) {
        database.raw
          .prepare("DELETE FROM providers WHERE id = ?")
          .run(provider.id);
        deletedProviders += 1;
      } else {
        database.raw
          .prepare(
            `UPDATE providers
             SET credential_ref = '',
                 base_url = 'redacted://nimi',
                 endpoint = NULL,
                 headers_json = '{}',
                 query_params_json = '{}',
                 enabled = 0
             WHERE id = ?`,
          )
          .run(provider.id);
        database.raw
          .prepare("UPDATE models SET enabled = 0 WHERE provider_id = ?")
          .run(provider.id);
        scrubbedProviders += 1;
      }
    }

    return { deletedProviders, scrubbedProviders };
  });
}

/**
 * Counts provider rows that still carry any non-sentinel credential, headers,
 * or query params. Used as a fail-closed pre-persistence invariant in Nimi mode.
 */
export function countUnscrubbedCredentialRows(
  database: NarrativeDatabase,
): number {
  const row = database.raw
    .prepare(
      `SELECT COUNT(*) AS count FROM providers
       WHERE (credential_ref != '' AND NOT (id = ? AND credential_ref = ?))
          OR (headers_json IS NOT NULL AND headers_json != '{}')
          OR (query_params_json IS NOT NULL AND query_params_json != '{}')`,
    )
    .get(NIMI_RUNTIME_PROVIDER_ID, NIMI_RUNTIME_CREDENTIAL_SENTINEL) as {
    count: number;
  };
  return Number(row?.count ?? 0);
}

export function assertNoPersistedCredentials(database: NarrativeDatabase): void {
  const remaining = countUnscrubbedCredentialRows(database);
  if (remaining > 0) {
    throw new Error(
      `Refusing to persist SQLite snapshot: ${remaining} provider row(s) still contain credentials or custom headers`,
    );
  }
}

function mapProvider(row: ProviderRow): StoredProvider {
  return {
    id: row.id,
    name: row.name,
    wireApi: row.wire_api,
    baseUrl: row.base_url,
    endpoint: row.endpoint,
    credentialRef: row.credential_ref,
    anthropicVersion: row.anthropic_version,
    headers: parseStringRecord(row.headers_json),
    queryParams: parseStringRecord(row.query_params_json),
    requestStartTimeoutMs: row.request_start_timeout_ms,
    streamIdleTimeoutMs: row.stream_idle_timeout_ms,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseStringRecord(value: string | null): Record<string, string> {
  if (value === null) return {};
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
