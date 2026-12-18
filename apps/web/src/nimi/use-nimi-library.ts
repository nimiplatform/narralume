import { useSyncExternalStore } from "react";

import {
  nimiSessionController,
  type NimiLibrarySnapshot,
} from "./session-controller";

export function useNimiLibrary(): NimiLibrarySnapshot {
  return useSyncExternalStore(
    (listener) => nimiSessionController.subscribe(listener),
    () => nimiSessionController.getSnapshot(),
    () => nimiSessionController.getSnapshot(),
  );
}
