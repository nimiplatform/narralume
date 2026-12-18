import { getLocale } from "../i18n";
import type { NimiTextSlotId } from "../kernel/nimi-bridge-protocol";

export interface AiRouteGuardMatch {
  readonly feature: string;
  readonly slotId: NimiTextSlotId;
}

function localizedFeature(zh: string, en: string): string {
  return getLocale() === "zh-CN" ? zh : en;
}

function parseJsonBody(body: unknown): Record<string, unknown> | null {
  if (!body) return null;
  if (typeof body === "string") {
    try {
      const parsed = JSON.parse(body) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return null;
}

/**
 * Identifies user-initiated API requests that invoke an AI model or enqueue an
 * AI run so Nimi guest-preview builds can invoke `requireNimiRuntime` BEFORE
 * creating any SQLite run row (preventing orphaned/stuck running jobs).
 *
 * Manual editing, draft/version saves, annotations, version restore, local
 * exports, and deterministic local queries return `null` so guest mode works
 * completely locally without ever popping Nimi login.
 */
export function matchAiRouteGuard(
  method: string,
  rawPath: string,
  body?: unknown,
): AiRouteGuardMatch | null {
  if (method.toUpperCase() !== "POST") return null;
  const path = rawPath.split("?")[0] ?? rawPath;
  const payload = parseJsonBody(body);

  // Chapter production & AI writing
  if (/^\/api\/projects\/[^/]+\/runs\/chapter$/.test(path)) {
    return {
      feature: localizedFeature("章节 AI 写作", "AI Chapter Drafting"),
      slotId: "writing",
    };
  }
  if (/^\/api\/projects\/[^/]+\/studio\/documents\/[^/]+\/selection-edits$/.test(path)) {
    return {
      feature: localizedFeature("选区 AI 改写", "AI Selection Edit"),
      slotId: "writing",
    };
  }
  if (/^\/api\/projects\/[^/]+\/cocreate\/sessions$/.test(path)) {
    return {
      feature: localizedFeature("角色共创室", "AI Co-Create Session"),
      slotId: "writing",
    };
  }
  if (/^\/api\/cocreate\/sessions\/[^/]+\/turns$/.test(path)) {
    if (payload?.generateReply === false) return null;
    return {
      feature: localizedFeature("角色共创对话", "AI Co-Create Turn"),
      slotId: "writing",
    };
  }
  if (/^\/api\/turns\/[^/]+\/swipes$/.test(path)) {
    return {
      feature: localizedFeature("重新生成共创回复", "Regenerate Co-Create Reply"),
      slotId: "writing",
    };
  }
  if (/^\/api\/cocreate\/sessions\/[^/]+\/adoptions$/.test(path)) {
    return {
      feature: localizedFeature("采纳共创场景", "Adopt Co-Create Scene"),
      slotId: "writing",
    };
  }
  if (/^\/api\/assistant\/conversations\/[^/]+\/messages$/.test(path)) {
    return {
      feature: localizedFeature("项目 AI 助手", "Project AI Assistant"),
      slotId: "writing",
    };
  }
  if (/^\/api\/assistant\/activities\/[^/]+\/actions$/.test(path)) {
    const action = typeof payload?.action === "string" ? payload.action : "";
    if (action === "confirm" || action === "retry" || action === "resume") {
      return {
        feature: localizedFeature("执行助手任务", "Execute Assistant Task"),
        slotId: "writing",
      };
    }
    return null;
  }
  if (/^\/api\/projects\/[^/]+\/styles\/extract$/.test(path)) {
    return {
      feature: localizedFeature("样文风格提炼", "AI Style Extraction"),
      slotId: "writing",
    };
  }
  if (/^\/api\/imports\/[^/]+\/analyze$/.test(path)) {
    return {
      feature: localizedFeature("旧稿 AI 解析", "AI Manuscript Analysis"),
      slotId: "planning",
    };
  }

  // Run continuation / regeneration / retry
  if (/^\/api\/runs\/[^/]+\/streams\/(continue|regenerate)$/.test(path)) {
    return {
      feature: localizedFeature("续写或重新生成", "Continue or Regenerate Run"),
      slotId: "writing",
    };
  }
  if (/^\/api\/runs\/[^/]+\/advance$/.test(path)) {
    return {
      feature: localizedFeature("推进运行任务", "Advance AI Run"),
      slotId: "writing",
    };
  }
  if (/^\/api\/runs\/[^/]+\/actions$/.test(path)) {
    const action = typeof payload?.action === "string" ? payload.action : "";
    if (
      action === "resume" ||
      action === "retry_chapter" ||
      action === "request_revision" ||
      action === "accept_plan"
    ) {
      return {
        feature: localizedFeature("继续运行 AI 任务", "Resume AI Run"),
        slotId: "writing",
      };
    }
    return null;
  }

  // Editorial review
  if (/^\/api\/projects\/[^/]+\/documents\/[^/]+\/reviews$/.test(path)) {
    return {
      feature: localizedFeature("章节 AI 审稿", "AI Editorial Review"),
      slotId: "review",
    };
  }

  // Planning / Foundation / Autopilot / Canon candidates
  if (path === "/api/projects/with-foundation") {
    return {
      feature: localizedFeature("AI 建书与故事建基", "AI Book Foundation"),
      slotId: "planning",
    };
  }
  if (/^\/api\/projects\/[^/]+\/foundation\/generate$/.test(path)) {
    return {
      feature: localizedFeature("生成故事建基方案", "Generate Story Foundation"),
      slotId: "planning",
    };
  }
  if (/^\/api\/projects\/[^/]+\/autopilot\/sessions$/.test(path)) {
    return {
      feature: localizedFeature("长篇自动推演", "AI Autopilot"),
      slotId: "planning",
    };
  }
  if (/^\/api\/autopilot\/sessions\/[^/]+\/actions$/.test(path)) {
    const action = typeof payload?.action === "string" ? payload.action : "";
    if (action === "resume" || action === "start") {
      return {
        feature: localizedFeature("恢复长篇推演", "Resume AI Autopilot"),
        slotId: "planning",
      };
    }
    return null;
  }
  if (/^\/api\/autopilot\/sessions\/[^/]+\/advance$/.test(path)) {
    return {
      feature: localizedFeature("推进长篇推演", "Advance AI Autopilot"),
      slotId: "planning",
    };
  }
  if (/^\/api\/autopilot\/sessions\/[^/]+\/steers$/.test(path)) {
    return {
      feature: localizedFeature("发送推演舵令", "AI Story Steer"),
      slotId: "planning",
    };
  }
  if (/^\/api\/projects\/[^/]+\/canon-spreads\/[^/]+\/candidates$/.test(path)) {
    return {
      feature: localizedFeature("生成设定候选", "Generate Canon Candidates"),
      slotId: "planning",
    };
  }

  return null;
}
