import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "../bridge";
import type { GitBranchComparison, GitBranchTip, GitCommitDetail, GitCommitLogPage } from "../bridge/types";
import { formatGitError } from "../git/branch-actions";
import { appendHistoryPage } from "../git/branch-review";
import { filterCommits } from "../git/commit-history";

const PAGE_SIZE = 40;

// The owner is keyed by repository and branch. Keep the loaded pages and filters
// when switching to a comparison, but never append a page from a moved ref.
export function useBranchHistory(
  cwd: string,
  rel: string,
  target: string,
  branchExcludes: readonly string[],
  revision: number,
  active: boolean,
) {
  const [log, setLog] = useState<GitCommitLogPage | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const [expandingEarlier, setExpandingEarlier] = useState(false);
  const [branchCommitHashes, setBranchCommitHashes] = useState<ReadonlySet<string> | null>(null);
  const [query, setQuery] = useState("");
  const [onlyUnpushed, setOnlyUnpushed] = useState(false);
  const [onlyMine, setOnlyMine] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [details, setDetails] = useState<Map<string, GitCommitDetail>>(() => new Map());
  const [detailError, setDetailError] = useState<{ hash: string; message: string } | null>(null);
  const generation = useRef(0);
  const loadedKey = useRef<string | null>(null);

  const excludeKey = branchExcludes.join("\0");
  const excludeList = useMemo(
    () => (excludeKey ? excludeKey.split("\0") : []),
    [excludeKey],
  );
  const useBranchScope = !showEarlier && excludeList.length > 0;
  const queryKey = JSON.stringify([revision, showEarlier, excludeKey]);

  const reload = useCallback(async (opts?: { preserveRows?: boolean }) => {
    const seq = ++generation.current;
    const preserve = Boolean(opts?.preserveRows);
    setLoading(true);
    if (preserve) setExpandingEarlier(true);
    setMore(false);
    setError("");
    setDetailError(null);
    const logOptions = useBranchScope
      ? { excludeRefs: excludeList, firstParent: true }
      : undefined;
    try {
      const page = await bridge.gitCommitLog(cwd, rel, PAGE_SIZE, 0, target, logOptions);
      if (seq !== generation.current) return;
      loadedKey.current = queryKey;
      setLog(page);
      setDetails(new Map());
      if (!page.unpushedCommits) setOnlyUnpushed(false);
      if (!page.hasCurrentUser) setOnlyMine(false);
      setSelected(prev => page.commits.some(c => c.hash === prev) ? prev : null);
    } catch (err) {
      if (seq === generation.current) {
        setError(formatGitError(err));
        if (!preserve) setLog(null);
      }
    } finally {
      if (seq === generation.current) {
        setLoading(false);
        setExpandingEarlier(false);
      }
    }
  }, [cwd, rel, target, useBranchScope, excludeList, queryKey]);

  useEffect(() => {
    if (active && loadedKey.current !== queryKey) {
      void reload({ preserveRows: expandingEarlier });
    }
  }, [active, reload, queryKey, expandingEarlier]);

  const expandEarlier = useCallback(() => {
    if (showEarlier || expandingEarlier) return;
    setBranchCommitHashes(log && !log.hasMore ? new Set(log.commits.map(c => c.hash)) : null);
    setExpandingEarlier(true);
    setShowEarlier(true);
  }, [showEarlier, expandingEarlier, log]);

  const collapseEarlier = useCallback(() => {
    if (!showEarlier || expandingEarlier) return;
    setBranchCommitHashes(null);
    setExpandingEarlier(true);
    setShowEarlier(false);
  }, [showEarlier, expandingEarlier]);

  const loadMore = async () => {
    if (!log?.hasMore || loading || more) return;
    const seq = generation.current;
    setMore(true);
    setError("");
    const logOptions = useBranchScope
      ? { excludeRefs: excludeList, firstParent: true }
      : undefined;
    try {
      const page = await bridge.gitCommitLog(cwd, rel, PAGE_SIZE, log.commits.length, target, logOptions);
      if (seq !== generation.current) return;
      const merged = appendHistoryPage(log, page);
      if (merged) setLog(merged);
      else void reload();
    } catch (err) {
      if (seq === generation.current) setError(formatGitError(err));
    } finally {
      if (seq === generation.current) setMore(false);
    }
  };

  const commits = useMemo(
    () => filterCommits(log?.commits ?? [], query, { onlyUnpushed, onlyMine }),
    [log, query, onlyUnpushed, onlyMine],
  );
  const commit = selected ? commits.find(c => c.hash === selected) : undefined;
  const hash = commit?.hash;
  const detail = hash ? details.get(hash) : undefined;
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active || !hash || detail || loading) return;
    let cancelled = false;
    setDetailError(null);
    void bridge.gitCommitDetail(cwd, rel, hash).then(result => {
      if (cancelled) return;
      setDetails(previous => {
        const next = new Map(previous);
        next.set(hash, result);
        if (next.size > 24) next.delete(next.keys().next().value!);
        return next;
      });
    }, err => {
      if (!cancelled) setDetailError({ hash, message: formatGitError(err) });
    });
    return () => { cancelled = true; };
  }, [cwd, rel, active, hash, detail, retry, loading]);

  const canLoadMore = Boolean(log?.hasMore && (!onlyUnpushed ||
    log.commits.filter(c => !c.pushed).length < log.unpushedCommits));
  return {
    log, loading, error, reload: () => void reload(), more, canLoadMore, loadMore,
    showEarlier, expandingEarlier, branchCommitHashes, expandEarlier, collapseEarlier,
    commits, commit, detail,
    detailError: detailError?.hash === hash ? detailError?.message : null,
    retryDetail: () => setRetry(n => n + 1),
    query, setQuery, onlyUnpushed, setOnlyUnpushed, onlyMine, setOnlyMine, setSelected,
  };
}

export interface BranchComparisonState {
  targetTip?: GitBranchTip;
  baseTip?: GitBranchTip;
  data?: GitBranchComparison;
  error?: string;
  loading: boolean;
  reload: () => void;
}

interface ComparisonRefs {
  cwd: string;
  rel: string;
  revision: number;
  target: string;
  base: string | null;
}

// Reuse only the labels of unchanged refs while fetching a new comparison.
// In particular, swapping the two refs still requires a fresh directional diff.
export function pendingComparisonTips(
  previous: (ComparisonRefs & { data?: Pick<GitBranchComparison, "targetTip" | "baseTip"> }) | undefined,
  next: ComparisonRefs,
) {
  if (!previous?.data || !next.base || previous.cwd !== next.cwd ||
    previous.rel !== next.rel || previous.revision !== next.revision) return {};
  const tipFor = (ref: string) => ref === previous.target ? previous.data?.targetTip
    : ref === previous.base ? previous.data?.baseTip : undefined;
  return { targetTip: tipFor(next.target), baseTip: tipFor(next.base) };
}

export function useBranchComparison(
  cwd: string,
  rel: string,
  target: string,
  base: string | null,
  revision: number,
  active: boolean,
): BranchComparisonState {
  const [result, setResult] = useState<ComparisonRefs & {
    attempt: number;
    data?: GitBranchComparison;
    error?: string;
  }>();
  const [retry, setRetry] = useState(0);
  const current = result?.cwd === cwd
    && result?.rel === rel
    && result?.target === target
    && result?.base === base
    && result?.revision === revision
    && result?.attempt === retry
    ? result
    : undefined;
  const cached = Boolean(current?.data);
  useEffect(() => {
    if (!active || !base || cached) return;
    let cancelled = false;
    void bridge.gitCompareBranch(cwd, rel, base, target).then(
      data => { if (!cancelled) setResult({ cwd, rel, target, base, revision, attempt: retry, data }); },
      err => { if (!cancelled) setResult({ cwd, rel, target, base, revision, attempt: retry, error: formatGitError(err) }); },
    );
    return () => { cancelled = true; };
  }, [cwd, rel, target, base, revision, retry, active, cached]);
  const loading = Boolean(active && base && !current);
  const tips = loading ? pendingComparisonTips(result, { cwd, rel, revision, target, base }) : current?.data;
  return {
    targetTip: tips?.targetTip,
    baseTip: tips?.baseTip,
    data: current?.data,
    error: current?.error,
    loading,
    reload: () => { setResult(undefined); setRetry(n => n + 1); },
  };
}
