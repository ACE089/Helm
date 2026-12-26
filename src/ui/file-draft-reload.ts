import type { WorkspaceFileContent } from "../bridge/types";

export interface DiskReloadHooks {
  readDisk: () => Promise<WorkspaceFileContent>;
  applyLoadedContent: (data: WorkspaceFileContent) => void;
  clearDraft: () => void;
  onError: (error: unknown) => void;
}

/** Read fresh disk content first and only clear the draft after a successful read; failures keep the draft. */
export async function reloadDiskThenClearDraft(hooks: DiskReloadHooks): Promise<boolean> {
  let data: WorkspaceFileContent;
  try {
    data = await hooks.readDisk();
  } catch (error) {
    hooks.onError(error);
    return false;
  }
  hooks.applyLoadedContent(data);
  hooks.clearDraft();
  return true;
}
