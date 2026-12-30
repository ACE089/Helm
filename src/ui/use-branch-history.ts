import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "../bridge";
import type { GitBranchComparison, GitCommitDetail, GitCommitLogPage } from "../bridge/types";
import { formatGitError } from "../git/branch-actions";
import { appendHistoryPage } from "../git/branch-review";
import { filterCommits, type CommitFilterScope } from "../git/commit-history";

const PAGE_SIZE = 40;

// The owner is keyed by repository and branch. Keep the loaded pages and filters
// when switching to a comparison, but never append a page from a moved ref.
export function useBranchHistory(cwd: string, rel: string, target: string, revision: number, active: boolean) {
  const [log, setLog] = useState<GitCommitLogPage | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<CommitFilterScope>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [details, setDetails] = useState<Map<string, GitCommitDetail>>(() => new Map());
  const [detailError, setDetailError] = useState<{ hash: string; message: string } | null>(null);
  const generation = useRef(0);
  const loadedRevision = useRef<number | null>(null);

  const reload = useCallback(async () => {
    const seq = ++generation.current;
    setLoading(true);
    setMore(false);
    setError("");
    setDetailError(null);
    try {
      const page = await bridge.gitCommitLog(cwd, rel, PAGE_SIZE, 0, target);
      if (seq !== generation.current) return;
      loadedRevision.current = revision;
      setLog(page);
      setDetails(new Map());
      if (!page.unpushedCommits) setScope("all");
      setSelected(prev => page.commits.some(c => c.hash === prev) ? prev : null);
    } catch (err) {
      if (seq === generation.current) {
        setError(formatGitError(err));
        setLog(null);
      }
    } finally {
      if (seq === generation.current) setLoading(false);
    }
  }, [cwd, rel, target, revision]);

  useEffect(() => {
    if (active && loadedRevision.current !== revision) void reload();
  }, [active, reload, revision]);

  const loadMore = async () => {
    if (!log?.hasMore || loading || more) return;
    const seq = generation.current;
    setMore(true);
    setError("");
    try {
      const page = await bridge.gitCommitLog(cwd, rel, PAGE_SIZE, log.commits.length, target);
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

  const commits = useMemo(() => filterCommits(log?.commits ?? [], query, scope), [log, query, scope]);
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

  const canLoadMore = log?.hasMore && (scope === "all" ||
    log.commits.filter(c => !c.pushed).length < log.unpushedCommits);
  return {
    log, loading, error, reload, more, canLoadMore, loadMore, commits, commit,
    detail, detailError: detailError?.hash === hash ? detailError?.message : null,
    retryDetail: () => setRetry(n => n + 1),
    query, setQuery, scope, setScope, setSelected,
  };
}

export interface BranchComparisonState {
  data?: GitBranchComparison;
  error?: string;
  loading: boolean;
  reload: () => void;
}

export function useBranchComparison(
  cwd: string,
  rel: string,
  target: string,
  base: string | null,
  revision: number,
  active: boolean,
): BranchComparisonState {
  const [result, setResult] = useState<{
    cwd: string;
    rel: string;
    target: string;
    base: string;
    revision: number;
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
  return {
    data: current?.data,
    error: current?.error,
    loading: Boolean(active && base && !current),
    reload: () => { setResult(undefined); setRetry(n => n + 1); },
  };
}
