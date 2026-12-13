// Whether the explorer server still answers. A request that fails at the network level (the server was stopped, as
// opposed to an HTTP error status) marks the connection lost; the next answer of any kind clears it. The page shows
// the loss in words and marks the index totals as not current. Shared by api.ts (writes it) and the components.
import { useSyncExternalStore } from "react";

/** The message of the error every failed request gets when the server cannot be reached (no trailing period). */
export const CONNECTION_LOST = "The explorer is no longer running";

let lost = false;
const listeners = new Set<() => void>();

export const connectionStore = {
  get: (): boolean => lost,
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  set(next: boolean): void {
    if (next === lost) return;
    lost = next;
    for (const l of listeners) l();
  },
};

/** True while the last request could not reach the server. */
export function useConnectionLost(): boolean {
  return useSyncExternalStore(connectionStore.subscribe, connectionStore.get, connectionStore.get);
}
