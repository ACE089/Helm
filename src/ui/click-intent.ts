import { useEffect, useMemo } from "react";

const DOUBLE_CLICK_GRACE_MS = 450;

export function useClickIntent(active = true) {
  const intent = useMemo(() => {
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    function cancel(key: string) {
      const timer = pending.get(key);
      if (timer !== undefined) clearTimeout(timer);
      pending.delete(key);
    }
    return {
      single(key: string, detail: number, run: () => void) {
        cancel(key);
        if (detail === 0) {
          run();
        } else if (detail === 1) {
          pending.set(
            key,
            setTimeout(() => {
              pending.delete(key);
              run();
            }, DOUBLE_CLICK_GRACE_MS),
          );
        }
      },
      double(key: string, run: () => void) {
        cancel(key);
        run();
      },
      clear() {
        for (const timer of pending.values()) clearTimeout(timer);
        pending.clear();
      },
    };
  }, []);
  useEffect(() => {
    if (!active) intent.clear();
    return () => intent.clear();
  }, [active, intent]);
  return intent;
}
