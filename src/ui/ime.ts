import { useCallback, useRef } from "react";

const POST_COMPOSITION_GUARD_MS = 150;

export interface ImeKeyEventLike {
  key: string;
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export function isImeComposing(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return event.isComposing === true || event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 || event.nativeEvent?.keyCode === 229;
}

export function useImeGuard() {
  const isComposingRef = useRef(false);
  const lastCompositionEndRef = useRef(-Infinity);

  const onCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
    lastCompositionEndRef.current = performance.now();
  }, []);

  const isImeEvent = useCallback((event: ImeKeyEventLike): boolean => {
    if (isComposingRef.current) return true;
    if (isImeComposing(event)) return true;
    if (event.key === "Process") return true;
    if (
      event.key === "Enter" &&
      performance.now() - lastCompositionEndRef.current < POST_COMPOSITION_GUARD_MS
    ) {
      return true;
    }
    return false;
  }, []);

  return {
    isComposingRef,
    onCompositionStart,
    onCompositionEnd,
    isImeEvent,
  };
}
