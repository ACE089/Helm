import { create } from "zustand";
import { reconcileEditingQueueIndex, type AttachmentItem, type EditingQueueTarget } from "./composer-model";

interface QueueEdit extends EditingQueueTarget {
  value: string;
  attachments: AttachmentItem[];
  token: symbol;
}

type EditUpdate = QueueEdit | undefined | ((prev?: QueueEdit) => QueueEdit | undefined);

// The composer and task center can both show the same queue. Keep its draft
// and delivery hold together, including while neither editor is mounted.
const useEdits = create<Map<string, QueueEdit>>(() => new Map());

export function setQueueEdit(owner: string, update: EditUpdate) {
  const edits = useEdits.getState();
  const previous = edits.get(owner);
  const next = typeof update === "function" ? update(previous) : update;
  if (next === previous) return;
  const copy = new Map(edits);
  if (next) copy.set(owner, next);
  else copy.delete(owner);
  useEdits.setState(copy, true);
}

export function useQueueEdit(owner: string) {
  const draft = useEdits((state) => state.get(owner));
  return [draft, (update: EditUpdate) => setQueueEdit(owner, update)] as const;
}

export function isEditingQueuedItem(owner: string, ids: string[] | undefined, index = 0) {
  const edit = useEdits.getState().get(owner);
  if (!edit) return false;
  return edit.id && ids ? edit.id === ids[index] : edit.index === index;
}

// Follow the row as earlier messages leave the queue. Release any draft when
// its row or conversation is explicitly removed, even if the editor is hidden.
export function reconcileQueueEdits(
  lookup: (owner: string) => { prompts: string[]; ids?: string[] } | undefined,
) {
  for (const [owner, edit] of useEdits.getState()) {
    const queue = lookup(owner);
    const next = queue && reconcileEditingQueueIndex(edit, queue.prompts, queue.ids);
    if (!next) setQueueEdit(owner, undefined);
    else if (next.index !== edit.index) setQueueEdit(owner, { ...edit, index: next.index });
  }
}
