import type { WorkspaceFileContent } from "../bridge/types";

const staged = new WeakMap<object, WorkspaceFileContent>();

export function stageFile(request: object, data: WorkspaceFileContent): void {
  staged.set(request, data);
}

export function takeFile(request: object): WorkspaceFileContent | undefined {
  const data = staged.get(request);
  staged.delete(request);
  return data;
}
