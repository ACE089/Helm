import { useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { useApp } from "../app-store";
import { bridge } from "../bridge";
import type {
  SearchWorkspaceSymbolOpts,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceSymbolMatch,
} from "../bridge/types";
import {
  applyCodeRefHover,
  clearStaleCodeRefHovers,
  type CodeRefHoverHandle,
} from "./code-hover-highlight";
import { isVirtualDependencyPath } from "./file-path-resolver";
import { fileViewerCache } from "./file-viewer-cache";
import {
  caretOffsetAt,
  declarationLineForLanguage,
  javaDeclarationLine,
  javaMethodLineInType,
  lookupExternalDependency,
  lookupJavaFiles,
  matchingFiles,
  plainOffsetInElement,
  readRelativeFileReference,
  referenceAt,
  textRangeInElement,
  type FileReference,
} from "./file-navigation";
import { msg } from "../locale";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const SCROLL_BURST_WINDOW_MS = 80;
const SCROLL_HOVER_RESUME_MS = 90;

function dirnameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

function inferLanguageFromPath(path: string): string | undefined {
  const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("!"));
  const name = path.slice(sep + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const ext = name.slice(dot + 1).toLowerCase();
  return ext === "class" ? "java" : ext;
}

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
  constant?: boolean;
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
  dependencySource?: boolean;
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
  dependencySource = false,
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
  const refHoverRef = useRef<CodeRefHoverHandle | null>(null);
  const cursorModeRef = useRef<"" | "pointer" | "progress">("");
  const navModActiveRef = useRef(false);
  const lastMissRef = useRef<{ lineEl: HTMLElement; offset: number; x: number; y: number } | null>(null);
  const pointerRef = useRef<{ x: number; y: number; inside: boolean }>({ x: 0, y: 0, inside: false });
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverRef = useRef<{ x: number; y: number; target: Element | null } | null>(null);
  const lastScrollAtRef = useRef(0);
  const scrollBurstActiveRef = useRef(false);
  const scrollResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setCursorMode = useCallback(
    (mode: "" | "pointer" | "progress") => {
      const container = containerRef.current;
      if (cursorModeRef.current === mode) return;
      cursorModeRef.current = mode;
      if (container) container.style.cursor = mode;
    },
    [containerRef],
  );

  const setNavMod = useCallback(
    (enabled: boolean) => {
      const container = containerRef.current;
      if (!container) {
        if (!enabled) navModActiveRef.current = false;
        return;
      }
      if (navModActiveRef.current === enabled) return;
      navModActiveRef.current = enabled;
      if (container.dataset) {
        if (enabled) container.dataset.navMod = "true";
        else delete container.dataset.navMod;
      } else if (typeof container.setAttribute === "function") {
        if (enabled) container.setAttribute("data-nav-mod", "true");
        else container.removeAttribute("data-nav-mod");
      }
    },
    [containerRef],
  );

  const cancelPendingHover = useCallback(() => {
    if (hoverRafRef.current !== null) {
      cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    pendingHoverRef.current = null;
  }, []);

  const clearScrollBurstTimer = useCallback(() => {
    if (scrollResumeTimerRef.current !== null) {
      clearTimeout(scrollResumeTimerRef.current);
      scrollResumeTimerRef.current = null;
    }
    scrollBurstActiveRef.current = false;
  }, []);

  const clearHoverVisual = useCallback(() => {
    if (refHoverRef.current) {
      refHoverRef.current.clear();
      refHoverRef.current = null;
    }
    if (cursorModeRef.current === "pointer") {
      setCursorMode("");
    }
  }, [setCursorMode]);

  const clearReferenceHover = useCallback(
    (event?: { type?: string }) => {
      if (event?.type === "mouseleave") {
        pointerRef.current.inside = false;
      }
      lastMissRef.current = null;
      cancelPendingHover();
      clearHoverVisual();
    },
    [cancelPendingHover, clearHoverVisual],
  );

  const referenceAtPoint = useCallback(
    (
      clientX: number,
      clientY: number,
      target: Element | null,
      hoverOnly: boolean,
    ): { ref: FileReference; lineEl: HTMLElement; lineNumber?: number; rects: DOMRect[] } | null => {
      if (!sourcePath) return null;
      const effectiveTarget =
        target && target.isConnected ? target : document.elementFromPoint(clientX, clientY);
      if (!effectiveTarget) return null;

      // Fast miss-cache check for sub-2px jitter while not hovering a hit.
      if (hoverOnly && !refHoverRef.current) {
        const prevMiss = lastMissRef.current;
        if (
          prevMiss &&
          prevMiss.lineEl.isConnected &&
          Math.abs(clientX - prevMiss.x) < 2 &&
          Math.abs(clientY - prevMiss.y) < 2 &&
          prevMiss.lineEl.contains(effectiveTarget)
        ) {
          return null;
        }
      }

      onModifierHoverStart?.();
      const lineEl = effectiveTarget.closest<HTMLElement>(lineSelector);
      if (!lineEl) return null;
      const ctx = resolveLineContext(lineEl);
      if (!ctx) return null;
      const caret = caretOffsetAt(clientX, clientY);
      const offset = caret ? plainOffsetInElement(lineEl, caret.node, caret.offset) : null;
      if (offset === null) return null;

      // Skip referenceAt & textRangeInElement when pointer remains on the same missed (lineEl, offset).
      if (hoverOnly && !refHoverRef.current) {
        const prevMiss = lastMissRef.current;
        if (prevMiss && prevMiss.lineEl === lineEl && prevMiss.offset === offset && prevMiss.lineEl.isConnected) {
          prevMiss.x = clientX;
          prevMiss.y = clientY;
          return null;
        }
      }

      const ref = referenceAt(ctx.line, offset, sourcePath, ctx.lines, ctx.lineIndex, { hoverOnly });
      if (!ref) {
        if (hoverOnly) lastMissRef.current = { lineEl, offset, x: clientX, y: clientY };
        return null;
      }
      const range = textRangeInElement(lineEl, ref.start, ref.end);
      if (!range) {
        if (hoverOnly) lastMissRef.current = { lineEl, offset, x: clientX, y: clientY };
        return null;
      }
      const rects = Array.from(range.getClientRects());
      const inside = rects.some(
        (rect) =>
          clientX >= rect.left - 1 &&
          clientX <= rect.right + 1 &&
          clientY >= rect.top - 1 &&
          clientY <= rect.bottom + 1,
      );
      if (!inside) {
        if (hoverOnly) lastMissRef.current = { lineEl, offset, x: clientX, y: clientY };
        return null;
      }
      lastMissRef.current = null;
      return { ref, lineEl, lineNumber: ctx.lineNumber, rects };
    },
    [lineSelector, onModifierHoverStart, resolveLineContext, sourcePath],
  );

  const evaluateHoverAt = useCallback(
    (clientX: number, clientY: number, target: Element | null) => {
      const hit = referenceAtPoint(clientX, clientY, target, true);
      if (!hit) {
        if (refHoverRef.current) clearHoverVisual();
        return;
      }
      const prev = refHoverRef.current;
      if (
        prev &&
        prev.el === hit.lineEl &&
        prev.start === hit.ref.start &&
        prev.end === hit.ref.end &&
        prev.el.isConnected
      ) {
        return;
      }
      if (prev) {
        prev.clear();
        refHoverRef.current = null;
      }
      const handle = applyCodeRefHover(hit.lineEl, hit.ref.start, hit.ref.end, hit.rects);
      if (!handle) {
        if (cursorModeRef.current === "pointer") {
          setCursorMode("");
        }
        return;
      }
      refHoverRef.current = handle;
      if (cursorModeRef.current !== "progress") {
        setCursorMode("pointer");
      }
    },
    [clearHoverVisual, referenceAtPoint, setCursorMode],
  );

  useEffect(() => {
    setFilePicker(null);
    setSymbolPicker(null);
    pickerSourceLineRef.current = undefined;
    navSeqRef.current += 1;
    setNavMod(false);
    clearScrollBurstTimer();
    clearReferenceHover();
    setCursorMode("");
    clearStaleCodeRefHovers(containerRef.current);
  }, [cwd, tabId, rightTabId, sourcePath, clearReferenceHover, clearScrollBurstTimer, containerRef, setCursorMode, setNavMod]);

  useEffect(() => {
    if (!active) {
      pointerRef.current.inside = false;
      setNavMod(false);
      clearScrollBurstTimer();
      clearReferenceHover();
      setCursorMode("");
      clearStaleCodeRefHovers(containerRef.current);
    }
  }, [active, clearReferenceHover, clearScrollBurstTimer, containerRef, setCursorMode, setNavMod]);

  useEffect(
    () => () => {
      setNavMod(false);
      clearScrollBurstTimer();
      clearReferenceHover();
      setCursorMode("");
      clearStaleCodeRefHovers(containerRef.current);
    },
    [clearReferenceHover, clearScrollBurstTimer, containerRef, setCursorMode, setNavMod],
  );

  useEffect(
    () => () => {
      navSeqRef.current += 1;
    },
    [active, cwd, tabId, rightTabId, sourcePath],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!active || event.repeat) return;
      const isModKey = IS_MAC ? event.key === "Meta" : event.key === "Control";
      if (!isModKey) return;
      setNavMod(true);
      const { x, y, inside } = pointerRef.current;
      if (!inside) return;
      const container = containerRef.current;
      if (!container) return;
      const target = document.elementFromPoint(x, y);
      if (!target || !container.contains(target)) {
        pointerRef.current.inside = false;
        return;
      }
      evaluateHoverAt(x, y, target);
    };
    const onRelease = (event: KeyboardEvent) => {
      if (event.key === "Meta" || event.key === "Control") {
        setNavMod(false);
        clearReferenceHover();
        clearStaleCodeRefHovers(containerRef.current);
      }
    };
    const onBlur = () => {
      pointerRef.current.inside = false;
      setNavMod(false);
      clearReferenceHover();
      clearStaleCodeRefHovers(containerRef.current);
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        pointerRef.current.inside = false;
        setNavMod(false);
        clearReferenceHover();
        clearStaleCodeRefHovers(containerRef.current);
      }
    };
    const onResize = () => {
      clearReferenceHover();
      clearStaleCodeRefHovers(containerRef.current);
    };
    const onScroll = () => {
      clearReferenceHover();
      const now = Date.now();
      const isBurst = now - lastScrollAtRef.current <= SCROLL_BURST_WINDOW_MS;
      lastScrollAtRef.current = now;
      if (!isBurst) return;
      scrollBurstActiveRef.current = true;
      if (scrollResumeTimerRef.current !== null) {
        clearTimeout(scrollResumeTimerRef.current);
      }
      scrollResumeTimerRef.current = setTimeout(() => {
        scrollResumeTimerRef.current = null;
        scrollBurstActiveRef.current = false;
        if (!active || !navModActiveRef.current || !pointerRef.current.inside) return;
        const containerEl = containerRef.current;
        if (!containerEl) return;
        const { x, y } = pointerRef.current;
        const target = document.elementFromPoint(x, y);
        if (target && containerEl.contains(target)) {
          evaluateHoverAt(x, y, target);
        }
      }, SCROLL_HOVER_RESUME_MS);
    };
    const onMouseLeave = () => {
      pointerRef.current.inside = false;
      clearReferenceHover();
    };
    const container = containerRef.current;
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onRelease);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibilityChange);
    container?.addEventListener("mouseleave", onMouseLeave);
    container?.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onRelease);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      container?.removeEventListener("mouseleave", onMouseLeave);
      container?.removeEventListener("scroll", onScroll, true);
    };
  }, [active, clearReferenceHover, containerRef, evaluateHoverAt, setNavMod, sourcePath]);

  const referenceFromPointer = useCallback(
    (
      event: MouseEvent,
      hoverOnly = false,
    ): { ref: FileReference; lineEl: HTMLElement; lineNumber?: number; rects: DOMRect[] } | null => {
      if (!sourcePath || !(IS_MAC ? event.metaKey : event.ctrlKey)) return null;
      if (active) setNavMod(true);
      const rawTarget = event.target instanceof Element ? event.target : null;
      const target = rawTarget && rawTarget.tagName === "TEXTAREA" ? null : rawTarget;
      return referenceAtPoint(event.clientX, event.clientY, target, hoverOnly);
    },
    [active, referenceAtPoint, setNavMod, sourcePath],
  );

  const handleCodeMouseMove = useCallback(
    (event: MouseEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY, inside: true };
      const mod = IS_MAC ? event.metaKey : event.ctrlKey;
      setNavMod(active && mod);
      if (!mod) {
        if (refHoverRef.current || hoverRafRef.current !== null || lastMissRef.current !== null) {
          clearReferenceHover();
        }
        return;
      }
      if (scrollBurstActiveRef.current) {
        return;
      }
      const cached = refHoverRef.current;
      if (
        cached &&
        cached.el.isConnected &&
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
      const rawTarget = event.target instanceof Element ? event.target : null;
      const target = rawTarget && rawTarget.tagName === "TEXTAREA" ? null : rawTarget;
      if (hoverRafRef.current === null) {
        evaluateHoverAt(event.clientX, event.clientY, target);
        hoverRafRef.current = requestAnimationFrame(() => {
          hoverRafRef.current = null;
          const pending = pendingHoverRef.current;
          pendingHoverRef.current = null;
          if (pending && pointerRef.current.inside) {
            evaluateHoverAt(pending.x, pending.y, pending.target);
          }
        });
      } else {
        pendingHoverRef.current = { x: event.clientX, y: event.clientY, target };
      }
    },
    [active, clearReferenceHover, evaluateHoverAt, setNavMod],
  );

  const handleCodeMouseDown = useCallback(
    (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (referenceFromPointer(event, true)) event.preventDefault();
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

  const readTargetFile = useCallback(
    async (targetCwd: string, path: string): Promise<WorkspaceFileContent> => {
      const cached = fileViewerCache.get(targetCwd, path);
      if (cached && (isVirtualDependencyPath(path) || cached.stamp !== null)) {
        return cached.content;
      }
      return bridge.readWorkspaceFile(targetCwd, path);
    },
    [],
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
        const data = await readTargetFile(cwd, path);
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
    [cwd, isNavigationCurrent, onJumpSameFileLine, readTargetFile, rightTabId, tabId],
  );

  const openTarget = useCallback(
    async (
      path: string,
      ref: FileReference,
      seq: number,
      expectedSourcePath: string,
      sourceLine?: number,
      preloaded?: WorkspaceFileContent,
    ) => {
      if (!cwd || !tabId) return;
      try {
        const data = preloaded ?? await readTargetFile(cwd, path);
        if (!isNavigationCurrent(seq, expectedSourcePath)) return;
        let line: number | undefined;
        if (data.content != null) {
          const symbol = ref.member ?? ref.externalDep?.symbol;
          if (ref.methodKind === "call" && ref.member && ref.typeName) {
            const directMethodLine = javaMethodLineInType(
              data.content,
              ref.typeName,
              ref.member,
              ref.arity,
            );
            if (directMethodLine !== undefined) {
              line = directMethodLine;
            } else if (!path.startsWith("jdk:/") && bridge.searchWorkspaceSymbol) {
              const ownerPkg = ref.targetPath ? dirnameOf(ref.targetPath) || undefined : ref.ownerPackage;
              const matches = await bridge.searchWorkspaceSymbol(cwd, ref.member, "declarations", {
                exts: ref.exts,
                sourcePath: expectedSourcePath,
                sourceLine,
                ownerType: ref.typeName,
                ...(ownerPkg ? { ownerPackage: ownerPkg } : {}),
                ...(ref.arity !== undefined ? { arity: ref.arity } : {}),
                callKind: "inherited",
              });
              if (!isNavigationCurrent(seq, expectedSourcePath)) return;
              if (matches.length === 1) {
                await openFileAtLine(matches[0].path, matches[0].line, seq, expectedSourcePath, sourceLine);
                return;
              }
              if (matches.length > 1) {
                pickerSourceLineRef.current = sourceLine;
                setSymbolPicker({
                  symbol: ref.member,
                  ownerType: ref.typeName,
                  mode: "declarations",
                  matches,
                  sourceLine,
                });
                return;
              }
              line = javaDeclarationLine(data.content, ref.typeName);
            } else {
              line = javaDeclarationLine(data.content, ref.typeName);
            }
          } else if (ref.typeName) {
            line = javaDeclarationLine(data.content, ref.typeName, ref.member, ref.arity);
          } else if (symbol) {
            line = declarationLineForLanguage(
              data.content,
              data.language ?? inferLanguageFromPath(path),
              symbol,
              ref.ownerType,
              ref.arity,
            );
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
    [cwd, isNavigationCurrent, openFileAtLine, readTargetFile, rightTabId, tabId],
  );

  const tryResolveExternalDep = useCallback(
    async (
      ref: FileReference,
      seq: number,
      expectedSourcePath: string,
      sourceLine?: number,
    ): Promise<boolean> => {
      const externalDep = ref.externalDep;
      const resolver = bridge.resolveExternalDependency;
      if (!externalDep || !resolver || !cwd || !tabId) return false;
      const sourceDir = ref.sourceDir ?? "";
      const result = await lookupExternalDependency(cwd, externalDep, sourceDir, () =>
        resolver(cwd, {
          ecosystem: externalDep.ecosystem,
          specifier: externalDep.specifier,
          ...(externalDep.symbol ? { symbol: externalDep.symbol } : {}),
          ...(externalDep.extraPackages ? { extraPackages: externalDep.extraPackages } : {}),
          sourcePath: expectedSourcePath,
        }),
      );
      if (!isNavigationCurrent(seq, expectedSourcePath)) return true;
      if (!result) return false;
      const line =
        result.line ??
        (result.content.content != null && externalDep.symbol
          ? declarationLineForLanguage(
              result.content.content,
              result.content.language ?? inferLanguageFromPath(result.path),
              externalDep.symbol,
              ref.typeName ?? ref.ownerType,
              ref.arity,
            )
          : undefined);
      void useApp.getState().openFileInWorkbench(result.path, {
        tabId,
        knownRelative: true,
        newTab: true,
        preloaded: result.content,
        sourceLocation: {
          rightTabId,
          path: expectedSourcePath,
          ...(sourceLine ? { line: sourceLine } : {}),
        },
        ...(line ? { line } : {}),
      });
      return true;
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
      setCursorMode("progress");
      const done = () => {
        if (navSeqRef.current === seq) {
          setCursorMode("");
        }
      };

      const searchSymbol = async (
        symbol: string,
        mode: "usages" | "declarations",
        ownerType?: string,
        overrides?: Partial<SearchWorkspaceSymbolOpts>,
      ): Promise<WorkspaceSymbolMatch[]> => {
        if (!bridge.searchWorkspaceSymbol) return [];
        return bridge.searchWorkspaceSymbol(cwd, symbol, mode, {
          exts: ref.exts,
          sourcePath: expectedSourcePath,
          sourceLine: hit.lineNumber,
          ownerType,
          ...(ref.ownerPackage ? { ownerPackage: ref.ownerPackage } : {}),
          ...(ref.arity !== undefined ? { arity: ref.arity } : {}),
          ...(ref.receiverExpr ? { receiverExpr: ref.receiverExpr } : {}),
          ...(ref.callKind ? { callKind: ref.callKind } : {}),
          ...overrides,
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

        // 2. Declarations -> Find Usages
        if (ref.methodKind === "declaration" || ref.constantKind === "declaration") {
          const symbol = ref.member ?? ref.query;
          const matches = await searchSymbol(symbol, "usages", ref.ownerType);
          if (!isNavigationCurrent(seq, expectedSourcePath)) return;
          if (matches.length === 1) {
            await openFileAtLine(matches[0].path, matches[0].line, seq, expectedSourcePath, hit.lineNumber);
          } else if (matches.length > 1) {
            pickerSourceLineRef.current = hit.lineNumber;
            setSymbolPicker({ symbol, ...(ref.constantKind ? { constant: true } : {}), ownerType: ref.ownerType, mode: "usages", matches, sourceLine: hit.lineNumber });
          } else {
            useApp.getState().showToast(msg("未找到「{symbol}」的用法", { symbol }), "info");
          }
          return;
        }

        // 3. Method call without a resolved type -> workspace declaration search
        if ((ref.methodKind === "call" && !ref.typeName) || ref.constantKind === "reference") {
          const symbol = ref.member ?? ref.query;
          const matches = await searchSymbol(symbol, "declarations", ref.ownerType);
          if (!isNavigationCurrent(seq, expectedSourcePath)) return;
          if (matches.length === 1) {
            await openFileAtLine(matches[0].path, matches[0].line, seq, expectedSourcePath, hit.lineNumber);
          } else if (matches.length > 1) {
            pickerSourceLineRef.current = hit.lineNumber;
            setSymbolPicker({ symbol, ...(ref.constantKind ? { constant: true } : {}), ownerType: ref.ownerType, mode: "declarations", matches, sourceLine: hit.lineNumber });
          } else {
            useApp.getState().showToast(ref.constantKind
              ? msg("工作区中未找到常量：{symbol}", { symbol })
              : msg("工作区中未找到方法：{symbol}", { symbol }), "warn");
          }
          return;
        }

        // Relative imports inside dependency sources are outside workspace search roots.
        if (ref.targetPath && !ref.suffix && !ref.typeName &&
          (dependencySource || ref.targetPath.startsWith("external:/"))) {
          const resolved = await readRelativeFileReference(
            cwd, ref, bridge.readWorkspaceFile,
            () => isNavigationCurrent(seq, expectedSourcePath),
          );
          if (!isNavigationCurrent(seq, expectedSourcePath)) return;
          if (resolved) {
            await openTarget(resolved.path, ref, seq, expectedSourcePath, hit.lineNumber, resolved.content);
          } else {
            useApp.getState().showToast(msg("工作区中未找到：{label}", { label: ref.targetPath }), "warn");
          }
          return;
        }

        // 4. Direct external dependency references without a local workspace target (Rust crates, Node packages, Go imports)
        if (ref.externalDep && !ref.targetPath && !ref.typeName && !ref.jdkPath) {
          const resolved = await tryResolveExternalDep(ref, seq, expectedSourcePath, hit.lineNumber);
          if (!isNavigationCurrent(seq, expectedSourcePath)) return;
          if (!resolved) {
            const label = ref.externalDep.symbol
              ? `${ref.externalDep.specifier} (${ref.externalDep.symbol})`
              : ref.externalDep.specifier;
            useApp.getState().showToast(msg("工作区中未找到：{label}", { label }), "warn");
          }
          return;
        }

        // 5. JDK / workspace file lookup (types, constants, typed method calls, local modules)
        if (ref.jdkPath && !ref.jdkPath.startsWith("jdk:/javax/")) {
          await openTarget(ref.jdkPath, ref, seq, expectedSourcePath, hit.lineNumber);
          return;
        }
        const hidden = ref.query.split("/").some((seg) => seg.startsWith("."));
        const exactJava = Boolean(ref.typeName) && /\.(?:java|kt|kts|class)$/i.test(expectedSourcePath);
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
        } else {
          if (ref.externalDep) {
            const resolved = await tryResolveExternalDep(ref, seq, expectedSourcePath, hit.lineNumber);
            if (resolved || !isNavigationCurrent(seq, expectedSourcePath)) return;
          }
          if (ref.jdkPath) {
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
      cwd,
      dependencySource,
      isNavigationCurrent,
      onJumpSameFileLine,
      openFileAtLine,
      openTarget,
      referenceFromPointer,
      rightTabId,
      setCursorMode,
      sourcePath,
      tabId,
      tryResolveExternalDep,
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
