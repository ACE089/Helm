export async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback if Clipboard API rejects.
  }
  try {
    const activeElement = document.activeElement as HTMLElement | null;
    const activeInput = activeElement as HTMLInputElement | HTMLTextAreaElement | null;
    const inputSelection = activeInput && typeof activeInput.selectionStart === "number"
      ? {
          start: activeInput.selectionStart,
          end: activeInput.selectionEnd,
          direction: activeInput.selectionDirection,
        }
      : null;
    const selection = document.getSelection();
    const ranges = Array.from({ length: selection?.rangeCount ?? 0 }, (_, index) =>
      selection!.getRangeAt(index).cloneRange(),
    );
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return document.execCommand("copy");
    } finally {
      textarea.remove();
      try {
        if (activeElement?.isConnected) {
          activeElement.focus({ preventScroll: true });
          if (inputSelection) {
            activeInput!.setSelectionRange(
              inputSelection.start,
              inputSelection.end,
              inputSelection.direction ?? undefined,
            );
          }
        }
        if (selection) {
          selection.removeAllRanges();
          for (const range of ranges) selection.addRange(range);
        }
      } catch {
        // The original editor or selection may have been removed while copying.
      }
    }
  } catch {
    return false;
  }
}
