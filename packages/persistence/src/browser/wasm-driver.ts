import type {
  BindableValue,
  SAHPoolUtil,
  Sqlite3Static,
} from "@sqlite.org/sqlite-wasm";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";

import type {
  SqliteRawDatabase,
  SqliteStatement,
  SqliteWalCheckpointResult,
} from "../driver.js";

export interface OpfsSahpoolDriverOptions {
  /** SQLite file name inside the OPFS SAH pool (default: "narralume.sqlite"). */
  filename?: string;
  /** Isolated OPFS SAHPool VFS name / directory (default: "narralume-pool"). */
  poolName?: string;
  /** Initial SAH slot capacity (default: 12). */
  initialCapacity?: number;
  /**
   * Optional consistent SQLite database bytes to hydrate into this isolated
   * pool before opening. Existing files in the pool are wiped first so stale
   * WAL/SHM frames can never mix with the hydrated replica.
   */
  initialBytes?: Uint8Array | null;
}

let sqlite3Promise: Promise<Sqlite3Static> | null = null;
const activePools = new Map<string, SAHPoolUtil>();

function getSqlite3(): Promise<Sqlite3Static> {
  sqlite3Promise ??= sqlite3InitModule();
  return sqlite3Promise;
}

function normalizeFilename(filename: string): string {
  return filename.startsWith("/") ? filename : `/${filename}`;
}

async function acquirePool(
  poolName: string,
  initialCapacity: number,
): Promise<SAHPoolUtil> {
  const existing = activePools.get(poolName);
  if (existing) {
    if (existing.isPaused()) {
      await existing.unpauseVfs();
    }
    return existing;
  }
  const sqlite3 = await getSqlite3();
  const poolUtil = await sqlite3.installOpfsSAHPoolVfs({
    name: poolName,
    directory: `.${poolName}`,
    initialCapacity,
  });
  activePools.set(poolName, poolUtil);
  return poolUtil;
}

/**
 * Permanently wipes and removes an isolated OPFS SAHPool directory by name.
 * Used when discarding guest drafts or purging private account replicas on
 * sign-out, revocation, or account switch.
 */
export async function wipeOpfsSahpool(poolName: string): Promise<void> {
  const existing = activePools.get(poolName);
  if (existing) {
    if (existing.isPaused()) {
      await existing.unpauseVfs();
    }
    await existing.wipeFiles();
    await existing.removeVfs();
    activePools.delete(poolName);
    return;
  }
  const sqlite3 = await getSqlite3();
  const poolUtil = await sqlite3.installOpfsSAHPoolVfs({
    name: poolName,
    directory: `.${poolName}`,
    initialCapacity: 6,
  });
  await poolUtil.wipeFiles();
  await poolUtil.removeVfs();
}

/**
 * 浏览器 OPFS 驱动：官方 @sqlite.org/sqlite-wasm 的 opfs-sahpool VFS。
 * 只能在 dedicated Web Worker 内初始化（OPFS SyncAccessHandle 的平台
 * 限制）；sahpool 是单 origin 单连接模型，第二个标签页初始化会失败，
 * 多标签仲裁由内核层（Web Locks）处理，驱动不重试。
 */
export async function createOpfsSahpoolDriver(
  filenameOrOptions: string | OpfsSahpoolDriverOptions = "narralume.sqlite",
): Promise<SqliteRawDatabase> {
  const options: OpfsSahpoolDriverOptions =
    typeof filenameOrOptions === "string"
      ? { filename: filenameOrOptions }
      : filenameOrOptions;
  const filename = options.filename ?? "narralume.sqlite";
  const poolName = options.poolName ?? "narralume-pool";
  const initialCapacity = options.initialCapacity ?? 12;
  const normalizedPath = normalizeFilename(filename);

  const poolUtil = await acquirePool(poolName, initialCapacity);

  if (options.initialBytes && options.initialBytes.byteLength > 0) {
    await poolUtil.wipeFiles();
    await poolUtil.importDb(normalizedPath, options.initialBytes);
  }

  // 必须显式用 pool 的 DB/VFS——裸 oo1.DB 会落在 wasm 内存 FS，重载即丢。
  // （运行时 normalizeArgs 支持 (filename, flags)；类型声明只写了 filename。）
  const DbCtor = poolUtil.OpfsSAHPoolDb as unknown as new (
    filename: string,
    flags: string,
  ) => InstanceType<Sqlite3Static["oo1"]["DB"]>;
  const db = new DbCtor(normalizedPath, "ct");
  let closed = false;

  // sahpool 官方建议：单连接配 exclusive 锁，WAL 可用且有小幅性能收益。
  db.exec(
    "PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;",
  );

  // 仓储层传的就是 SQL 值（string/number/bigint/null/Uint8Array），按位绑定。
  const bindable = (params: unknown[]): BindableValue[] =>
    params as BindableValue[];

  function queryRows(
    sql: string,
    params: unknown[],
  ): Record<string, unknown>[] {
    return db.exec({
      sql,
      bind: bindable(params),
      rowMode: "object",
      returnValue: "resultRows",
    }) as Record<string, unknown>[];
  }

  function runTruncateWalCheckpoint(): SqliteWalCheckpointResult {
    const rows = queryRows("PRAGMA wal_checkpoint(TRUNCATE);", []);
    const row = rows[0] ?? {};
    const checkpoint: SqliteWalCheckpointResult = {
      busy: Number(row.busy ?? 0),
      log: Number(row.log ?? 0),
      checkpointed: Number(row.checkpointed ?? 0),
    };
    if (checkpoint.busy !== 0) {
      throw new Error(
        `SQLite WAL checkpoint could not complete (busy=${checkpoint.busy}, log=${checkpoint.log}, checkpointed=${checkpoint.checkpointed})`,
      );
    }
    return checkpoint;
  }

  function closeDb(): void {
    if (closed) return;
    closed = true;
    db.close();
  }

  return {
    prepare(sql: string): SqliteStatement {
      return {
        run(...params: unknown[]) {
          db.exec({ sql, bind: bindable(params) });
          // prepare() 绑定的都是单条语句，changes() 即该语句的改动行数。
          // lastInsertRowid 无消费方（id 全部由应用侧生成），恒为 0。
          return {
            changes: db.changes() as number,
            lastInsertRowid: 0,
          };
        },
        get(...params: unknown[]) {
          return queryRows(sql, params)[0];
        },
        all(...params: unknown[]) {
          return queryRows(sql, params);
        },
      };
    },
    exec(sql: string) {
      db.exec(sql);
    },
    close() {
      closeDb();
    },
    async checkpointAndExportBytes() {
      const checkpoint = runTruncateWalCheckpoint();
      const bytes = await poolUtil.exportFile(normalizedPath);
      return { bytes, checkpoint };
    },
    // 下载我的库（D6）：先执行 PRAGMA wal_checkpoint(TRUNCATE)，
    // 确保导出的主数据库字节包含所有已提交事务。
    async exportBytes() {
      runTruncateWalCheckpoint();
      return poolUtil.exportFile(normalizedPath);
    },
    async wipePool() {
      closeDb();
      await poolUtil.wipeFiles();
      await poolUtil.removeVfs();
      activePools.delete(poolName);
    },
    async releasePool() {
      closeDb();
      if (!poolUtil.isPaused()) {
        poolUtil.pauseVfs();
      }
    },
  };
}
