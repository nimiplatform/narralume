import type { QueryClient } from "@tanstack/react-query";

/**
 * Resets TanStack Query state when switching Nimi libraries (authenticated
 * hydration on reload, account switch, guest import, or sign-out/revocation):
 * - Removes inactive cached entries immediately so private data from a previous
 *   account never lingers in memory.
 * - Resets and refetches active mounted observers (`resetQueries({ type: "active" })`)
 *   so deep-linked routes like `#/projects/:id/studio?document=...` never get
 *   stuck on a skeleton loader (unlike `queryClient.clear()`, which drops
 *   entries without triggering active refetches in TanStack Query v5).
 */
export function resetNimiLibraryQueryCache(queryClient: QueryClient): void {
  queryClient.removeQueries({ type: "inactive" });
  void queryClient.resetQueries({ type: "active" });
}
