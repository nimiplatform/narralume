import { getNimiShell } from "@nimiplatform/app-shell";

import { apiErrorHint, apiErrorMessage } from "../lib/api";
import { useI18n } from "../i18n";
import { isNimiConnectionRequiredError } from "../nimi/env";

/* 错误注记：ApiError 的错误码提示优先，回退到后端 message。
   NIMI_CONNECTION_REQUIRED 走克制的连接引导提示，不弹红色故障条。 */

interface ErrorNoteProps {
  error: unknown;
  title?: string;
}

export function ErrorNote({ error, title }: ErrorNoteProps) {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";

  if (isNimiConnectionRequiredError(error)) {
    const message = apiErrorMessage(error);
    const slotId = error.slotId;
    const isSlotIssue =
      error.reason === "slot-unconfigured" || error.reason === "slot-blocked";
    return (
      <div
        className="error-note error-note--nimi-prompt"
        role="status"
        aria-live="polite"
      >
        <p className="error-note__title">
          {isSlotIssue
            ? isZh
              ? "需配置 Nimi 模型槽位"
              : "Nimi Model Slot Required"
            : isZh
              ? "需要连接 Nimi PC"
              : "Nimi PC Connection Required"}
        </p>
        <p className="error-note__message">{message}</p>
        <div className="error-note__action">
          <button
            type="button"
            className="nimi-library-bar__btn nimi-library-bar__btn--primary"
            onClick={() => {
              const shell = getNimiShell();
              if (!shell) return;
              if (isSlotIssue) {
                shell.openCenter({
                  section: "models",
                  ...(slotId ? { slotId } : {}),
                });
              } else {
                shell.openCenter({ section: "account" });
              }
            }}
          >
            {isSlotIssue
              ? isZh
                ? "在 Nimi Center 配置模型"
                : "Configure Model in Nimi Center"
              : isZh
                ? "打开 Nimi Center 连接"
                : "Open Nimi Center"}
          </button>
        </div>
      </div>
    );
  }

  const hint = apiErrorHint(error);
  const message = apiErrorMessage(error);
  return (
    <div className="error-note" role="alert">
      <p className="error-note__title">
        {title ?? t("components.errorNote.defaultTitle")}
      </p>
      <p className="error-note__message">{message}</p>
      {hint && hint !== message ? (
        <p className="error-note__hint">{hint}</p>
      ) : null}
    </div>
  );
}
