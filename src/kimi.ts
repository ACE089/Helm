import type { AcpSessionInfo, SessionSummary } from "./bridge/types";
import { msg } from "./locale";
import { routerPath } from "./router/ledger";

const key = "helm.kimi.session-ids";

export function kimiIds(): string[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(data)
      ? data.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
  } catch {
    return [];
  }
}

export function linkKimi(ids: string[]): boolean {
  const valid = ids.filter((id) => typeof id === "string" && id.length > 0);
  if (valid.length === 0) return true;
  try {
    localStorage.setItem(key, JSON.stringify([...new Set([...kimiIds(), ...valid])]));
    return true;
  } catch {
    return false;
  }
}

export function unlinkKimi(id: string) {
  try {
    localStorage.setItem(key, JSON.stringify(kimiIds().filter((other) => other !== id)));
  } catch {
    return;
  }
}

export function kimiModifiedAtMs(updatedAt: string | null | undefined): number {
  const parsed = updatedAt ? Date.parse(updatedAt) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function kimiSummary(session: AcpSessionInfo): SessionSummary {
  return {
    harness: "kimi",
    id: session.sessionId,
    path: "",
    cwd: session.cwd,
    projectName: session.cwd.split("/").filter(Boolean).at(-1) ?? session.cwd,
    title: session.title || msg("新会话"),
    modifiedAtMs: kimiModifiedAtMs(session.updatedAt),
  };
}

export function mergeKimi(sessions: SessionSummary[], list: AcpSessionInfo[]): SessionSummary[] {
  const linked = new Set(kimiIds());
  const rows = new Map(
    list
      .filter((s) => s.sessionId && s.cwd && !routerPath(s.cwd) && linked.has(s.sessionId))
      .map((s) => [s.sessionId, kimiSummary(s)]),
  );
  return [
    ...sessions.filter((s) => s.harness !== "kimi" || (linked.has(s.id) && !rows.has(s.id))),
    ...rows.values(),
  ];
}

export function hiddenKimiIds(hiddenAcpSessions: readonly string[]): Set<string> {
  const hidden = new Set<string>();
  for (const entry of hiddenAcpSessions) {
    if (entry.startsWith("kimi:")) {
      const id = entry.slice("kimi:".length);
      if (id) hidden.add(id);
    }
  }
  return hidden;
}

export function kimiImportCandidates(
  list: readonly AcpSessionInfo[],
  excludedIds: ReadonlySet<string> = new Set(),
): AcpSessionInfo[] {
  const linked = new Set(kimiIds());
  const unique = new Map<string, AcpSessionInfo>();
  for (const session of list) {
    if (!session.sessionId || !session.cwd) continue;
    if (routerPath(session.cwd)) continue;
    if (linked.has(session.sessionId) || excludedIds.has(session.sessionId)) continue;
    if (!unique.has(session.sessionId)) unique.set(session.sessionId, session);
  }
  return Array.from(unique.values()).sort(
    (a, b) => kimiModifiedAtMs(b.updatedAt) - kimiModifiedAtMs(a.updatedAt),
  );
}
