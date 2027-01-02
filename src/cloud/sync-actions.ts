import type { SyncDiffItem, SyncDirection, SyncResolutionAction } from "./types";

export function syncDeletesTarget(item: SyncDiffItem, direction: SyncDirection, action: SyncResolutionAction) {
  return action === "confirmDelete" || (direction === "toLocal"
    ? action === "keepRemote" && !item.remoteExists && item.localExists
    : action === "keepLocal" && !item.localExists && item.remoteExists);
}

export function syncWritesTarget(action: SyncResolutionAction, direction: SyncDirection) {
  return action !== "skip" && action !== (direction === "toLocal" ? "keepLocal" : "keepRemote");
}
