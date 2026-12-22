import "./library-bar.css";

import { useState } from "react";

import { useI18n } from "../i18n";
import { nimiSessionController } from "./session-controller";
import { useNimiLibrary } from "./use-nimi-library";

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function NimiLibraryBanner() {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const snapshot = useNimiLibrary();
  const [busy, setBusy] = useState(false);
  const [dismissedRecoveryKey, setDismissedRecoveryKey] = useState<string | null>(
    null,
  );

  if (!snapshot.nimiMode) return null;

  const showSyncNotice =
    snapshot.syncState === "conflict" ||
    snapshot.syncState === "error" ||
    (snapshot.syncState === "dirty-offline" && snapshot.dirty);

  const recovery = snapshot.lastRecovery;
  const recoveryKey = recovery
    ? `${recovery.interruptedRuns}:${recovery.pausedQueuedRuns}:${recovery.interruptedCalls}:${recovery.interruptedStreams}`
    : null;
  const showRecovery = Boolean(recovery && recoveryKey !== dismissedRecoveryKey);

  // Non-intrusive chrome: in normal guest mode and normal connected states
  // (hydrating/syncing/confirmed or clean transient disconnect handled by
  // <nimi-shell>), render nothing at all (0px top intrusion).
  if (!showSyncNotice && !showRecovery) return null;

  let primaryLabel = "";
  let detailLabel = "";
  if (snapshot.syncState === "conflict") {
    primaryLabel = isZh ? "书库同步冲突" : "Library sync conflict";
    detailLabel = isZh
      ? "检测到另一端已更新托管书库。本机与远端副本均已保留，请选择保留方式。"
      : "Another session updated your managed library. Both copies are preserved — choose how to resolve.";
  } else if (snapshot.syncState === "dirty-offline") {
    primaryLabel = isZh ? "本机有未同步修改" : "Unsynced local edits";
    detailLabel = isZh
      ? "Nimi PC 暂时断开，未同步修改保留在本机工作副本中。"
      : "Nimi PC is disconnected; uncommitted edits remain in your local working copy.";
  } else if (snapshot.syncState === "error") {
    primaryLabel = isZh ? "书库同步失败" : "Library sync failed";
    detailLabel =
      snapshot.lastError ??
      (isZh ? "持久化到 Nimi PC 失败，请重试。" : "Failed to persist to Nimi PC.");
  }

  const runAction = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {showSyncNotice ? (
        <div
          className="nimi-library-bar"
          data-mode={snapshot.mode}
          data-state={snapshot.syncState}
          role="status"
          aria-live="polite"
        >
          <div className="nimi-library-bar__status">
            <span className="nimi-library-bar__dot" aria-hidden="true" />
            <span className="nimi-library-bar__primary">{primaryLabel}</span>
            <span className="nimi-library-bar__detail">{detailLabel}</span>
          </div>
          <div className="nimi-library-bar__actions">
            {snapshot.syncState === "conflict" ? (
              <>
                <button
                  type="button"
                  className="nimi-library-bar__btn nimi-library-bar__btn--primary"
                  disabled={busy}
                  onClick={() =>
                    void runAction(() =>
                      nimiSessionController.resolveConflictKeepLocal(),
                    )
                  }
                >
                  {isZh ? "保留本机修改" : "Keep Local Copy"}
                </button>
                <button
                  type="button"
                  className="nimi-library-bar__btn"
                  disabled={busy}
                  onClick={() =>
                    void runAction(() =>
                      nimiSessionController.resolveConflictUseRemote(),
                    )
                  }
                >
                  {isZh ? "采用 Nimi PC 版本" : "Load Nimi PC Version"}
                </button>
                {snapshot.conflict?.localConflictSnapshotPath ? (
                  <button
                    type="button"
                    className="nimi-library-bar__btn"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        const path = snapshot.conflict?.localConflictSnapshotPath;
                        if (!path) return;
                        const { bytes, filename } =
                          await nimiSessionController.downloadConflictSnapshot(
                            path,
                          );
                        triggerBlobDownload(
                          new Blob([bytes.slice()], {
                            type: "application/octet-stream",
                          }),
                          filename,
                        );
                      })
                    }
                  >
                    {isZh ? "下载本机冲突副本" : "Download Local Copy"}
                  </button>
                ) : null}
              </>
            ) : (
              <button
                type="button"
                className="nimi-library-bar__btn nimi-library-bar__btn--primary"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    nimiSessionController.requestSyncToNimiPc(
                      isZh ? "同步到 Nimi PC" : "Sync to Nimi PC",
                    ),
                  )
                }
              >
                {isZh ? "立即同步" : "Sync Now"}
              </button>
            )}
          </div>
        </div>
      ) : null}
      {showRecovery && recovery ? (
        <div className="nimi-recovery-bar" role="status">
          <span>
            {isZh
              ? `上次页面刷新或关闭时有 ${recovery.interruptedRuns + recovery.pausedQueuedRuns} 条进行中的 AI 任务已安全标记为中断/暂停（不会自动重复计费调用），已生成的部分内容保留在运行记录中。`
              : `${recovery.interruptedRuns + recovery.pausedQueuedRuns} in-flight AI run(s) from before reload were safely marked interrupted/paused instead of auto-retrying; partial outputs remain inspectable in Runs.`}
          </span>
          <button
            type="button"
            className="nimi-library-bar__btn"
            onClick={() => setDismissedRecoveryKey(recoveryKey)}
          >
            {isZh ? "知道了" : "Dismiss"}
          </button>
        </div>
      ) : null}
    </>
  );
}

export function NimiGuestImportDialog() {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const snapshot = useNimiLibrary();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pending = snapshot.pendingGuestImport;
  if (!snapshot.nimiMode || !pending) return null;

  const handleImport = async () => {
    setBusy(true);
    setError(null);
    try {
      await nimiSessionController.importPendingGuestDrafts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async () => {
    setBusy(true);
    setError(null);
    try {
      await nimiSessionController.discardPendingGuestDrafts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadGuestDraft = () => {
    const download = nimiSessionController.buildPendingGuestDraftDownload();
    if (!download) return;
    triggerBlobDownload(download.blob, download.filename);
  };

  return (
    <div
      className="nimi-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nimi-guest-import-title"
    >
      <div className="nimi-modal">
        <p className="nimi-modal__eyebrow mono">NIMI GUEST DRAFT</p>
        <h2 id="nimi-guest-import-title" className="nimi-modal__title">
          {isZh
            ? "检测到未登录前的草稿，是否导入到当前 Nimi 书库？"
            : "Local guest drafts detected — import into your Nimi library?"}
        </h2>
        <p className="nimi-modal__body">
          {isZh
            ? `连接 Nimi PC 前，你的浏览器本地访客书库中共有 ${pending.projectCount} 部作品。为避免混用访客数据与账户书库，请明确选择导入或丢弃：`
            : `Your isolated browser guest library contains ${pending.projectCount} project(s) created before connecting Nimi PC. Choose explicitly whether to import or discard them:`}
        </p>
        {pending.projectTitles.length > 0 ? (
          <ul className="nimi-modal__list">
            {pending.projectTitles.slice(0, 8).map((title, index) => (
              <li key={`${title}-${index}`}>{title}</li>
            ))}
          </ul>
        ) : null}
        {error ? <p className="nimi-modal__body">{error}</p> : null}
        <div className="nimi-modal__actions">
          <button
            type="button"
            className="nimi-library-bar__btn"
            disabled={busy}
            onClick={handleDownloadGuestDraft}
          >
            {isZh ? "下载本地草稿" : "Download Guest Draft"}
          </button>
          <button
            type="button"
            className="nimi-library-bar__btn"
            disabled={busy}
            onClick={() => nimiSessionController.dismissGuestImportPromptForNow()}
          >
            {isZh ? "稍后决定" : "Decide Later"}
          </button>
          <button
            type="button"
            className="nimi-library-bar__btn"
            disabled={busy}
            onClick={() => void handleDiscard()}
          >
            {isZh ? "丢弃本地访客草稿" : "Discard Guest Drafts"}
          </button>
          <button
            type="button"
            className="nimi-library-bar__btn nimi-library-bar__btn--primary"
            disabled={busy}
            onClick={() => void handleImport()}
          >
            {busy
              ? isZh
                ? "正在导入…"
                : "Importing…"
              : isZh
                ? "导入到当前 Nimi 书库"
                : "Import into Nimi Library"}
          </button>
        </div>
      </div>
    </div>
  );
}
