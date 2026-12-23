import { useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type { WorkspaceFileEntry, WorkspaceSymbolMatch } from "../bridge/types";
import {
  caretOffsetAt,
  clearHighlight,
  javaDeclarationLine,
  javaMethodDeclarationLine,
  lookupJavaFiles,
  matchingFiles,
  paintHighlight,
  plainOffsetInElement,
  referenceAt,
  textRangeInElement,
  type FileReference,
} from "./file-navigation";
import { msg } from "../locale";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

export interface CodeLineContext {
  line: string;
  lines: readonly string[];
  /** 0-based index into `lines` when available. */
  lineIndex?: number;
  /** 1-based line number in the file on disk (used to exclude self declaration in Find Usages). */
  lineNumber?: number;
}

export interface FilePickerState {
  entries: WorkspaceFileEntry[];
  ref: FileReference;
  sourceLine?: number;
}

export interface SymbolPickerState {
  symbol: string;
  ownerType?: string;
  mode: "usages" | "declarations";
  matches: WorkspaceSymbolMatch[];
  sourceLine?: number;
}

export interface UseCodeNavigationOptions {
  cwd?: string;
  tabId?: string;
  rightTabId?: string;
  sourcePath: string | null;
  active?: boolean;
  containerRef: RefObject<HTMLElement | null>;
  lineSelector: string;
  resolveLineContext: (lineEl: HTMLElement) => CodeLineContext | null;
  onJumpSameFileLine?: (line: number) => void;
  onModifierHoverStart?: () => void;
}

export function useCodeNavigation({
  cwd,
  tabId,
  rightTabId,
  sourcePath,
  active = true,
  containerRef,
  lineSelector,
  resolveLineContext,
  onJumpSameFileLine,
  onModifierHoverStart,
}: UseCodeNavigationOptions) {
  const [filePicker, setFilePicker] = useState<FilePickerState | null>(null);
  const [symbolPicker, setSymbolPicker] = useState<SymbolPickerState | null>(null);

  const navSeqRef = useRef(0);
  const pickerSourceLineRef = useRef<number | undefined>(undefined);
  const livePathRef = useRef<string | null>(sourcePath);
  livePathRef.current = sourcePath;
  const refHoverRef = useRef<{ el: HTMLElement; start: number; rects: DOMRect[] } | null>(null);

  const clearReferenceHover = useCallback(() => {
    refHoverRef.current = null;
    clearHighlight("helm-ref");
    if (containerRef.current) containerRef.current.style.cursor = "";
  }, [containerRef]);

  useEffect(() => {
    setFilePicker(null);
    setSymbolPicker(null);
    pickerSourceLineRef.current = undefined;
    navSeqRef.current += 1;
    clearReferenceHover();
  }, [sourcePath, clearReferenceHover]);

  useEffect(() => clearReferenceHover, [clearReferenceHover]);

  useEffect(
    () => () => {
      navSeqRef.current += 1;
    },
    [active, cwd, tabId, sourcePath],
  );

  useEffect(() => {
    const onRelease = (event: KeyboardEvent) => {
      if (event.key === "Meta" || event.key === "Control") clearReferenceHover();
    };
    window.addEventListener("keyup", onRelease);
    window.addEventListener("blur", clearReferenceHover);
    return () => {
      window.removeEventListener("keyup", onRelease);
      window.removeEventListener("blur", clearReferenceHover);
    };
  }, [clearReferenceHover]);

  const referenceFromPointer = useCallback(
    (
      event: MouseEvent,
    ): { ref: FileReference; lineEl: HTMLElement; lineNumber?: number } | null => {
      if (!sourcePath || !(IS_MAC ? event.metaKey : event.ctrlKey)) return null;
      onModifierHoverStart?.();
      const lineEl = (event.target as Element).closest<HTMLElement>(lineSelector);
      if (!lineEl) return null;
      const ctx = resolveLineContext(lineEl);
      if (!ctx) return null;
      const caret = caretOffsetAt(event.clientX, event.clientY);
      const offset = caret ? plainOffsetInElement(lineEl, caret.node, caret.offset) : null;
      if (offset === null) return null;
      const ref = referenceAt(ctx.line, offset, sourcePath, ctx.lines, ctx.lineIndex);
      if (!ref) return null;
      const range = textRangeInElement(lineEl, ref.start, ref.end);
      if (!range) return null;
      const inside = Array.from(range.getClientRects()).some(
        (rect) =>
          event.clientX >= rect.left - 1 &&
          event.clientX <= rect.right + 1 &&
          event.clientY >= rect.top - 1 &&
          event.clientY <= rect.bottom + 1,
      );
      return inside ? { ref, lineEl, lineNumber: ctx.lineNumber } : null;
    },
    [lineSelector, onModifierHoverStart, resolveLineContext, sourcePath],
  );

  const handleCodeMouseMove = useCallback(
    (event: MouseEvent) => {
      const cached = refHoverRef.current;
      if (
        cached &&
        (IS_MAC ? event.metaKey : event.ctrlKey) &&
        cached.rects.some(
          (rect) =>
            event.clientX >= rect.left - 1 &&
            event.clientX <= rect.right + 1 &&
            event.clientY >= rect.top - 1 &&
            event.clientY <= rect.bottom + 1,
        )
      ) {
        return;
      }
      const hit = referenceFromPointer(event);
      if (!hit) {
        if (refHoverRef.current) clearReferenceHover();
        return;
      }
      const prev = refHoverRef.current;
      if (prev && prev.el === hit.lineEl && prev.start === hit.ref.start) return;
      const range = textRangeInElement(hit.lineEl, hit.ref.start, hit.ref.end);
      if (!range) return;
      refHoverRef.current = {
        el: hit.lineEl,
        start: hit.ref.start,
        rects: Array.from(range.getClientRects()),
      };
      paintHighlight("helm-ref", [range]);
      if (containerRef.current) containerRef.current.style.cursor = "pointer";
    },
    [clearReferenceHover, containerRef, referenceFromPointer],
  );

  const handleCodeMouseDown = useCallback(
    (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (referenceFromPointer(event)) event.preventDefault();
    },
    [referenceFromPointer],
  );

  const isNavigationCurrent = useCallback(
    (seq: number, expectedSourcePath: string) => {
      if (navSeqRef.current !== seq || livePathRef.current !== expectedSourcePath || !cwd || !tabId) {
        return false;
      }
      const state = useApp.getState();
      if (state.activeTabId !== tabId || state.tabs[tabId]?.cwd !== cwd) return false;
      if (state.settingsOpen || state.tasksOpen) return false;
      return !document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]');
    },
    [cwd, tabId],
  );

  const openFileAtLine = useCallback(
    async (
      path: string,
      line: number | undefined,
      seq: number,
      expectedSourcePath: string,
      sourceLine?: number,
    ) => {
      if (!cwd || !tabId) return;
      if (onJumpSameFileLine && path === expectedSourcePath && line) {
        useApp.getState().recordFileNavJump(
          tabId,
          { rightTabId, path: expectedSourcePath, ...(sourceLine ? { line: sourceLine } : {}) },
          { rightTabId, path, line },
        );
        onJumpSameFileLine(line);
        return;
      }
      try {
        const data = await bridge.readWorkspaceFile(cwd, path);
        if (!isNavigationCurrent(seq, expectedSourcePath)) return;
        void useApp.getState().openFileInWorkbench(path, {
          tabId,
          knownRelative: true,
          newTab: true,
          preloaded: data,
          sourceLocation: {
            rightTabId,
            path: expectedSourcePath,
            ...(sourceLine ? { line: sourceLine } : {}),
          },
          ...(line ? { line } : {}),
        });
      } catch (err) {
        if (navSeqRef.current === seq) {
          useApp.getState().showToast(msg("打开失败：{error}", { error: formatError(err) }), "error");
        }
      }
    },
    [cwd, isNavigationCurrent, onJumpSameFileLine, rightTabId, tabId],
  );

  const openTarget = useCallback(
    async (
      path: string,
      ref: FileReference,
      seq: number,
      expectedSourcePath: string,
      sourceLine?: number,
    ) => {
      if (!cwd || !tabId) return;
      try {
        const data = await bridge.readWorkspaceFile(cwd, path);
        if (!isNavigationCurrent(seq, expectedSourcePath)) return;
        let line: number | undefined;
        if (data.content != null) {
          if (ref.typeName) {
            line = javaDeclarationLine(data.content, ref.typeName, ref.member);
          } else if (ref.member) {
            line = javaMethodDeclarationLine(data.content, ref.member, ref.ownerType);
          }
        }
        void useApp.getState().openFileInWorkbench(path, {
          tabId,
          knownRelative: true,
          newTab: true,
          preloaded: data,
          sourceLocation: {
            rightTabId,
            path: expectedSourcePath,
            ...(sourceLine ? { line: sourceLine } : {}),
          },
          ...(line ? { line } : {}),
        });
      } catch (err) {
        if (navSeqRef.current === seq) {
          useApp.getState().showToast(msg("打开失败：{error}", { error: formatError(err) }), "error");
        }
      }
    },
    [cwd, isNavigationCurrent, rightTabId, tabId],
  );

  const openSymbolMatch = useCallback(
    (match: WorkspaceSymbolMatch) => {
      const seq = ++navSeqRef.current;
      const sourceLine = pickerSourceLineRef.current;
      pickerSourceLineRef.current = undefined;
      void openFileAtLine(match.path, match.line, seq, livePathRef.current ?? "", sourceLine);
    },
    [openFileAtLine],
  );

  const handleCodeClick = useCallback(
    (event: MouseEvent) => {
      if (event.button !== 0 || !cwd || !tabId || !sourcePath) return;
      const hit = referenceFromPointer(event);
      if (!hit) return;
      event.preventDefault();
      event.stopPropagation();
      clearReferenceHover();

      const seq = ++navSeqRef.current;
      const expectedSourcePath = sourcePath;
      const ref = hit.ref;
      if (containerRef.current) containerRef.current.style.cursor = "progress";
      const done = () => {
        if (navSeqRef.current === seq && containerRef.current) {
          containerRef.current.style.cursor = "";
        }
      };

      const searchSymbol = async (
        symbol: string,
        mode: "usages" | "declarations",
        ownerType?: string,
      ): Promise<WorkspaceSymbolMatch[]> => {
        if (!bridge.searchWorkspaceSymbol) return [];
        return bridge.searchWorkspaceSymbol(cwd, symbol, mode, {
          exts: ref.exts,
          sourcePath: expectedSourcePath,
          sourceLine: hit.lineNumber,
          ownerType,
        });
      };

      const resolve = async () => {
        // 1. Direct same-file jump (e.g. local method call, nested enum/class member)
        if (ref.sameFileLine) {
          if (onJumpSameFileLine) {
            useApp.getState().recordFileNavJump(
              tabId,
              {
                rightTabId,
                path: expectedSourcePath,
                ...(hit.lineNumber ? { line: hit.lineNumber } : {}),
              },
              { rightTabId, path: expectedSourcePath, line: ref.sameFileLine },
            );
            onJumpSameFileLine(ref.sameFileLine);
          } else {
            await openFileAtLine(expectedSourcePath, ref.sameFileLine, seq, expectedSourcePath, hit.lineNumber);
          }
          return;
        }

        // 2. Method declaration -> Find Usages
        if (ref.methodKind === "declaration") {
          const symbol = ref.member ?? ref.query;
          const matches = await searchSymbol(symbol, "usages", ref.ownerType);
          if (!isNavigationCurrent(seq, expectedSourcePath)) return;
          if (matches.length === 1) {
            await openFileAtLine(matches[0].path, matches[0].line, seq, expectedSourcePath, hit.lineNumber);
          } else if (matches.length > 1) {
            pickerSourceLineRef.current = hit.lineNumber;
            setSymbolPicker({ symbol, ownerType: ref.ownerType, mode: "usages", matches, sourceLine: hit.lineNumber });
          } else {
            useApp.getState().showToast(msg("未找到「{symbol}」的用法", { symbol }), "info");
          }
          return;
        }

        // 3. Method call without a resolved type -> workspace declaration search
        if (ref.methodKind === "call" && !ref.typeName) {
          const symbol = ref.member ?? ref.query;
          const matches = await searchSymbol(symbol, "declarations", ref.ownerType);
          if (!isNavigationCurrent(seq, expectedSourcePath)) return;
          if (matches.length === 1) {
            await openFileAtLine(matches[0].path, matches[0].line, seq, expectedSourcePath, hit.lineNumber);
          } else if (matches.length > 1) {
            pickerSourceLineRef.current = hit.lineNumber;
            setSymbolPicker({ symbol, ownerType: ref.ownerType, mode: "declarations", matches, sourceLine: hit.lineNumber });
          } else {
            useApp.getState().showToast(msg("工作区中未找到方法：{symbol}", { symbol }), "warn");
          }
          return;
        }

        // 4. JDK / workspace file lookup (types, constants, typed method calls, TS/JS imports)
        if (ref.jdkPath && !ref.jdkPath.startsWith("jdk:/javax/")) {
          await openTarget(ref.jdkPath, ref, seq, expectedSourcePath, hit.lineNumber);
          return;
        }
        const hidden = ref.query.split("/").some((seg) => seg.startsWith("."));
        const exactJava = Boolean(ref.typeName) && /\.(?:java|kt|kts)$/i.test(expectedSourcePath);
        const entries = exactJava
          ? await lookupJavaFiles(cwd, ref.query, () =>
              bridge.searchWorkspaceFiles(cwd, ref.query, hidden, true),
            )
          : await bridge.searchWorkspaceFiles(cwd, ref.query, hidden);
        if (!isNavigationCurrent(seq, expectedSourcePath)) return;
        const found = matchingFiles(ref, entries);
        if (found.length === 1) {
          await openTarget(found[0].path, ref, seq, expectedSourcePath, hit.lineNumber);
        } else if (found.length > 1) {
          pickerSourceLineRef.current = hit.lineNumber;
          setFilePicker({ entries: found, ref, sourceLine: hit.lineNumber });
        } else if (ref.jdkPath) {
          await openTarget(ref.jdkPath, ref, seq, expectedSourcePath, hit.lineNumber);
        } else if (ref.methodKind === "call" && ref.member) {
          // Fallback for nested classes or inherited methods whose owner isn't a standalone file
          const matches = await searchSymbol(ref.member, "declarations", ref.ownerType);
          if (!isNavigationCurrent(seq, expectedSourcePath)) return;
          if (matches.length === 1) {
            await openFileAtLine(matches[0].path, matches[0].line, seq, expectedSourcePath, hit.lineNumber);
          } else if (matches.length > 1) {
            pickerSourceLineRef.current = hit.lineNumber;
            setSymbolPicker({
              symbol: ref.member,
              ownerType: ref.ownerType,
              mode: "declarations",
              matches,
              sourceLine: hit.lineNumber,
            });
          } else {
            const label = ref.typeName ? `${ref.typeName}.${ref.member}` : ref.member;
            useApp.getState().showToast(msg("工作区中未找到：{label}", { label }), "warn");
          }
        } else {
          const label = ref.typeName ?? ref.query.split("/").pop() ?? ref.query;
          useApp.getState().showToast(msg("工作区中未找到：{label}", { label }), "warn");
        }
      };

      resolve()
        .catch((err: unknown) => {
          if (navSeqRef.current === seq) {
            useApp.getState().showToast(msg("跳转失败：{error}", { error: formatError(err) }), "error");
          }
        })
        .finally(done);
    },
    [
      clearReferenceHover,
      containerRef,
      cwd,
      isNavigationCurrent,
      onJumpSameFileLine,
      openFileAtLine,
      openTarget,
      referenceFromPointer,
      rightTabId,
      sourcePath,
      tabId,
    ],
  );

  const chooseFileEntry = useCallback(
    (entry: WorkspaceFileEntry, ref: FileReference) => {
      const seq = ++navSeqRef.current;
      const sourceLine = pickerSourceLineRef.current;
      pickerSourceLineRef.current = undefined;
      void openTarget(entry.path, ref, seq, livePathRef.current ?? "", sourceLine);
    },
    [openTarget],
  );

  return {
    filePicker,
    setFilePicker,
    symbolPicker,
    setSymbolPicker,
    clearReferenceHover,
    handleCodeMouseMove,
    handleCodeMouseDown,
    handleCodeClick,
    chooseFileEntry,
    openSymbolMatch,
  };
}
