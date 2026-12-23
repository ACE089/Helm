import { useEffect, useMemo, useState } from "react";
import { textToSegments } from "../chat/composer-model";
import type { SubagentRecord } from "../chat/subagents";
import type { SwarmBoard } from "../bridge/types";
import { bridge } from "../bridge";
import { useApp, type TabState } from "../app-store";
import { relativeTime } from "../format";
import { nativeSessionId } from "../harness";
import { msg } from "../locale";
import {
  IconAlertTriangle,
  IconChevronRight,
  IconClock,
  IconMinus,
  SubagentAvatar,
} from "./Icons";
import { SubagentsPane } from "./SubagentsPane";
import { TimelineMark, type TimelineMarkState } from "./TimelineMark";
import { useNow } from "./use-now";

type PanelTab = "members" | "board" | "tasks";

function appendCoordinatorDraft(tab: TabState, request: string) {
  const state = useApp.getState();
  if (state.activeTabId !== tab.id) return;
  const current = state.tabs[tab.id];
  if (!current || current.chat.sessionId !== tab.chat.sessionId) return;
  state.setDraftSegments([
    ...current.segments,
    ...textToSegments(`${current.draft ? "\n" : ""}${request}`),
  ]);
  requestAnimationFrame(() => {
    const active = useApp.getState();
    if (active.activeTabId !== tab.id || active.tabs[tab.id]?.chat.sessionId !== tab.chat.sessionId) return;
    document.querySelector<HTMLElement>('[role="textbox"][contenteditable="true"]')?.focus();
  });
}

function statusLabel(status: SubagentRecord["status"]): string {
  switch (status) {
    case "running": return msg("工作中");
    case "waiting": return msg("等待消息");
    case "completed": return msg("已完成");
    case "failed": return msg("执行失败");
    case "interrupted": return msg("已取消");
  }
}

function statusColor(status: SubagentRecord["status"]): string {
  switch (status) {
    case "running": return "text-blue";
    case "waiting": return "text-warn";
    case "completed": return "text-ok";
    case "failed": return "text-danger";
    case "interrupted": return "text-subtle";
  }
}

function MemberStatusMark({ status }: { status: SubagentRecord["status"] }) {
  if (status === "completed") return <TimelineMark state="completed" />;
  if (status === "running") {
    return <span className="mx-1 h-2 w-2 rounded-full bg-blue" aria-hidden="true" />;
  }
  if (status === "waiting") return <IconClock size={14} className="text-warn" />;
  if (status === "failed") return <IconAlertTriangle size={14} className="text-danger" />;
  return <IconMinus size={14} className="text-subtle" />;
}

function memberTask(board: SwarmBoard, member: SubagentRecord): string | undefined {
  return board.tasks[member.name] ??
    (member.sessionId ? board.tasks[member.sessionId] : undefined) ??
    board.tasks[member.id];
}

function taskMarkState(status?: SubagentRecord["status"]): TimelineMarkState {
  switch (status) {
    case "completed": return "completed";
    case "running": return "current";
    case "waiting": return "waiting";
    case "failed": return "failed";
    case "interrupted": return "cancelled";
    default: return "pending";
  }
}

function CoordinatorDraftActions({
  tab,
  member,
}: {
  tab: TabState;
  member?: SubagentRecord;
}) {
  const [task, setTask] = useState("");
  const [name, setName] = useState("");
  const [newTask, setNewTask] = useState("");

  const fieldClassName =
    "min-w-0 w-full rounded-md border border-line bg-surface px-2.5 py-2 text-ui-sm text-ink placeholder:text-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40";
  const actionClassName =
    "rounded-md px-2.5 py-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40";

  return (
    <details className="group border-b border-line px-3 py-1.5">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1 text-ui-sm text-muted outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-blue/40">
        <IconChevronRight size={13} className="transition-transform group-open:rotate-90" />
        <span className="font-medium text-ink">{member ? msg("成员管理") : msg("添加成员")}</span>
        <span className="min-w-0 flex-1 truncate text-ui-xs text-subtle">{msg("写入主会话草稿，确认发送后由协调者执行。")}</span>
      </summary>
      <div className="flex min-w-0 flex-col gap-2.5 pb-2 pt-1">
        <p className="text-ui-xs leading-5 text-subtle">{msg("写入主会话草稿，确认发送后由协调者执行。")}</p>
        {member ? (
          <>
            <div className="flex flex-wrap gap-1">
              <button
                type="button"
                className={actionClassName}
                onClick={() => appendCoordinatorDraft(tab, msg("请联系成员「{name}」，确认当前进展和阻塞，并将回复同步到消息板。", { name: member.name }))}
              >
                {msg("联系")}
              </button>
              <button
                type="button"
                className={actionClassName}
                onClick={() => appendCoordinatorDraft(tab, msg("请协调者停止成员「{name}」，并说明原因。", { name: member.name }))}
              >
                {msg("停止成员")}
              </button>
            </div>
            <label className="flex min-w-0 flex-col gap-1 text-ui-xs text-muted">
              {msg("任务说明")}
              <textarea
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className={fieldClassName}
                rows={2}
                value={task}
                placeholder={msg("写下要交给协调者的内容")}
                onChange={(event) => setTask(event.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={!task.trim()}
              className={`${actionClassName} self-start disabled:cursor-not-allowed disabled:opacity-40`}
              onClick={() => {
                appendCoordinatorDraft(tab, msg("请为成员「{name}」分派任务：{task}", { name: member.name, task: task.trim() }));
                setTask("");
              }}
            >
              {msg("分派任务")}
            </button>
          </>
        ) : (
          <>
            <label className="flex min-w-0 flex-col gap-1 text-ui-xs text-muted">
              {msg("成员名称")}
              <input
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className={fieldClassName}
                value={name}
                placeholder={msg("例如 tester")}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="flex min-w-0 flex-col gap-1 text-ui-xs text-muted">
              {msg("任务说明")}
              <textarea
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                className={fieldClassName}
                rows={2}
                value={newTask}
                placeholder={msg("写下要交给协调者的内容")}
                onChange={(event) => setNewTask(event.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={!name.trim() || !newTask.trim()}
              className={`${actionClassName} self-start disabled:cursor-not-allowed disabled:opacity-40`}
              onClick={() => {
                appendCoordinatorDraft(tab, msg("请协调者添加一名新成员，名称建议为「{name}」，任务：{task}", { name: name.trim(), task: newTask.trim() }));
                setName("");
                setNewTask("");
              }}
            >
              {msg("添加成员")}
            </button>
          </>
        )}
      </div>
    </details>
  );
}

function MemberRow({
  member,
  task,
  now,
  onSelect,
}: {
  member: SubagentRecord;
  task?: string;
  now: number;
  onSelect: (id: string) => void;
}) {
  const activity = member.updatedAtMs ?? member.createdAtMs;
  return (
    <button
      type="button"
      onClick={() => onSelect(member.id)}
      title={[task, member.model, member.name].filter(Boolean).join(" · ")}
      className="group flex min-w-0 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40"
    >
      <SubagentAvatar
        seed={member.id || member.name}
        size={23}
        active={member.status === "running"}
        className="shrink-0"
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{member.name}</span>
          <span className={`inline-flex shrink-0 items-center gap-1 text-ui-xs ${statusColor(member.status)}`}>
            <MemberStatusMark status={member.status} />
            {statusLabel(member.status)}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2 text-ui-xs">
          <span className="min-w-0 flex-1 truncate text-muted">{task || msg("未分配任务")}</span>
          {member.model && <span className="max-w-[34%] shrink-0 truncate text-subtle">{member.model}</span>}
          {activity !== undefined && <span className="shrink-0 text-subtle">{relativeTime(activity, now)}</span>}
        </span>
      </span>
    </button>
  );
}

function MemberList({
  board,
  members,
  now,
  onSelect,
}: {
  board: SwarmBoard;
  members: SubagentRecord[];
  now: number;
  onSelect: (id: string) => void;
}) {
  const groups: { id: string; title: string; items: SubagentRecord[] }[] = [
    { id: "running", title: msg("工作中"), items: members.filter((member) => member.status === "running") },
    { id: "waiting", title: msg("等待消息"), items: members.filter((member) => member.status === "waiting") },
    {
      id: "ended",
      title: msg("已结束"),
      items: members.filter((member) => member.status !== "running" && member.status !== "waiting"),
    },
  ];
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-2">
      {groups.map((group) => group.items.length > 0 && (
        <section key={group.id} className="mb-4 last:mb-0">
          <h3 className="px-2.5 pb-1 text-ui-xs font-medium text-subtle">
            {group.title} <span className="tabular-nums">{group.items.length}</span>
          </h3>
          <div className="flex min-w-0 flex-col gap-0.5">
            {group.items.map((member) => (
              <MemberRow
                key={member.id}
                member={member}
                task={memberTask(board, member)}
                now={now}
                onSelect={onSelect}
              />
            ))}
          </div>
        </section>
      ))}
      {members.length === 0 && (
        <div className="px-3 py-8 text-center text-ui-sm text-subtle">{msg("还没有成员")}</div>
      )}
    </div>
  );
}

function BoardMessages({
  board,
  membersByName,
  tab,
}: {
  board: SwarmBoard;
  membersByName: Map<string, SubagentRecord>;
  tab: TabState;
}) {
  if (board.messages.length === 0) {
    return <div className="px-3 py-8 text-center text-ui-sm text-subtle">{msg("消息板还没有消息")}</div>;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-3">
      {board.messages.map((message) => {
        const member = membersByName.get(message.agent);
        const isBrief = message.kind === "brief";
        const author = member?.name ?? (message.agent === "coordinator" ? msg("协调者") : message.agent);
        return (
          <article
            key={`${message.seq}-${message.agent}`}
            className="min-w-0 rounded-xl border border-line bg-surface-2/40 px-3 py-2.5"
          >
            <div className="mb-1.5 flex min-w-0 items-center gap-2">
              <SubagentAvatar seed={member?.id ?? message.agent} size={19} active={member?.status === "running"} />
              <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-ink">
                {author}
              </span>
              <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-ui-xs ${
                isBrief ? "bg-blue/8 text-blue" : "bg-surface-3 text-muted"
              }`}>
                {isBrief ? msg("协调说明") : msg("回复")}
              </span>
              <time className="shrink-0 text-ui-xs text-subtle">{message.time}</time>
            </div>
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-ui-sm leading-5 text-ink">
              {message.text}
            </p>
            {member && (
              <div className="mt-1.5 flex justify-end">
                <button
                  type="button"
                  onClick={() => appendCoordinatorDraft(tab, msg("请通过协调者回复 @{name}：", { name: member.name }))}
                  className="rounded-md px-2 py-1 text-ui-xs text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40"
                >
                  {msg("草拟回复")}
                </button>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

function TaskRow({
  name,
  description,
  member,
  last,
  onSelect,
}: {
  name: string;
  description: string;
  member?: SubagentRecord;
  last: boolean;
  onSelect: (id: string) => void;
}) {
  const markState = taskMarkState(member?.status);
  const content = (
    <>
      {!last && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-[-7px] left-[20px] top-[22px] w-px bg-line"
        />
      )}
      <TimelineMark state={markState} className="relative z-[1]" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-3 break-words text-ui-sm leading-5 text-ink">{description}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-ui-xs text-muted">
          {member && <SubagentAvatar seed={member.id || name} size={15} active={member.status === "running"} />}
          <span className="min-w-0 truncate">{member?.name ?? name}</span>
        </span>
      </span>
      <span className={`shrink-0 pl-2 text-ui-xs ${member ? statusColor(member.status) : "text-subtle"}`}>
        {member ? statusLabel(member.status) : msg("待处理")}
      </span>
    </>
  );
  return member ? (
    <button
      type="button"
      onClick={() => onSelect(member.id)}
      className="relative grid min-w-0 w-full grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2.5 px-3 py-1.5 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40"
    >
      {content}
    </button>
  ) : (
    <div className="relative grid min-w-0 grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2.5 px-3 py-1.5">
      {content}
    </div>
  );
}

function TaskLane({
  title,
  goal,
  taskNames,
  board,
  membersByName,
  onSelect,
}: {
  title: string;
  goal?: string;
  taskNames: string[];
  board: SwarmBoard;
  membersByName: Map<string, SubagentRecord>;
  onSelect: (id: string) => void;
}) {
  return (
    <section className="min-w-0 rounded-xl border border-line bg-surface-2/40 px-1 py-2">
      <div className="px-3 pb-1">
        <h3 className="text-ui-sm font-medium text-ink">{title}</h3>
        {goal && <p className="mt-0.5 line-clamp-2 break-words text-ui-xs leading-5 text-muted">{goal}</p>}
      </div>
      {taskNames.map((name, index) => (
        <TaskRow
          key={`${name}-${index}`}
          name={name}
          description={board.tasks[name] ?? name}
          member={membersByName.get(name)}
          last={index === taskNames.length - 1}
          onSelect={onSelect}
        />
      ))}
    </section>
  );
}

function TaskLanes({
  board,
  membersByName,
  onSelect,
  tab,
}: {
  board: SwarmBoard;
  membersByName: Map<string, SubagentRecord>;
  onSelect: (id: string) => void;
  tab: TabState;
}) {
  const grouped = new Set(board.threads.flatMap((thread) => thread.tasks));
  const ungrouped = Object.keys(board.tasks).filter((name) => !grouped.has(name));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
      {board.threads.map((thread) => (
        <TaskLane
          key={thread.id}
          title={thread.title}
          goal={thread.goal}
          taskNames={thread.tasks}
          board={board}
          membersByName={membersByName}
          onSelect={onSelect}
        />
      ))}
      {ungrouped.length > 0 && (
        <TaskLane
          title={msg("任务")}
          taskNames={ungrouped}
          board={board}
          membersByName={membersByName}
          onSelect={onSelect}
        />
      )}
      {board.threads.length === 0 && ungrouped.length === 0 && (
        <div className="py-8 text-center text-ui-sm text-subtle">{msg("暂无任务")}</div>
      )}
      <CoordinatorDraftActions key="add-member" tab={tab} />
    </div>
  );
}

export function SwarmMemberAvatars({ members }: { members: readonly SubagentRecord[] }) {
  const visibleMembers = members.slice(0, 4);
  if (visibleMembers.length === 0) return null;
  return (
    <div
      className="flex shrink-0 items-center gap-0.5 pt-0.5"
      title={msg("{count} 位成员", { count: members.length })}
    >
      {visibleMembers.map((member) => (
        <SubagentAvatar
          key={member.id}
          seed={member.id || member.name}
          size={22}
          active={member.status === "running"}
        />
      ))}
    </div>
  );
}

export function SwarmPanel({
  tab,
  selectedSubagentId,
  onSelectSubagent,
}: {
  tab: TabState;
  selectedSubagentId: string | null;
  onSelectSubagent: (id: string | null) => void;
}) {
  const [boardSnapshot, setBoardSnapshot] = useState<{
    sessionId: string;
    board: SwarmBoard | null;
  }>({ sessionId: "", board: null });
  const [activeTab, setActiveTab] = useState<PanelTab>("members");
  const now = useNow(15_000);
  const sessionId = tab.chat.sessionId
    ? nativeSessionId(tab.harness, tab.chat.sessionId)
    : "";
  const board = boardSnapshot.sessionId === sessionId ? boardSnapshot.board : null;
  const members = useMemo(
    () => Object.values(tab.chat.subagents ?? {}).sort((a, b) => (
      (b.updatedAtMs ?? b.createdAtMs ?? 0) - (a.updatedAtMs ?? a.createdAtMs ?? 0)
    )),
    [tab.chat.subagents],
  );
  const membersByName = useMemo(
    () => new Map(members.map((member) => [member.name, member])),
    [members],
  );
  const liveWork = tab.chat.status === "running" ||
    tab.chat.status === "starting" ||
    members.some((member) => member.status === "running" || member.status === "waiting");

  if (boardSnapshot.sessionId !== sessionId) {
    setBoardSnapshot({ sessionId, board: null });
    setActiveTab("members");
  }

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let sequence = 0;

    const refresh = async () => {
      if (!sessionId || !bridge?.getSwarmBoard || inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      const requestSequence = ++sequence;
      try {
        const result = await bridge.getSwarmBoard(sessionId);
        const current = useApp.getState().tabs[tab.id];
        if (
          !cancelled &&
          requestSequence === sequence &&
          current?.chat.sessionId === tab.chat.sessionId
        ) {
          setBoardSnapshot({ sessionId, board: result });
        }
      } catch {
        return;
      } finally {
        inFlight = false;
      }
    };

    void refresh();
    const interval = liveWork ? setInterval(() => void refresh(), 4000) : undefined;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      sequence += 1;
      if (interval) clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [sessionId, liveWork, tab.id, tab.chat.sessionId]);

  if (selectedSubagentId) {
    const member = tab.chat.subagents?.[selectedSubagentId];
    return (
      <SubagentsPane
        tab={tab}
        selectedSubagentId={selectedSubagentId}
        onSelectSubagent={onSelectSubagent}
        swarmTask={board && member ? memberTask(board, member) : undefined}
        swarmActions={board
          ? <CoordinatorDraftActions key={selectedSubagentId} tab={tab} member={member} />
          : undefined}
      />
    );
  }
  if (!board) {
    return (
      <SubagentsPane
        tab={tab}
        selectedSubagentId={null}
        onSelectSubagent={onSelectSubagent}
      />
    );
  }

  const running = members.filter((member) => member.status === "running").length;
  const waiting = members.filter((member) => member.status === "waiting").length;
  const ended = members.length - running - waiting;
  const tabs: { id: PanelTab; label: string; count: number }[] = [
    { id: "members", label: msg("成员"), count: members.length },
    { id: "board", label: msg("消息板"), count: board.messages.length },
    { id: "tasks", label: msg("任务"), count: Object.keys(board.tasks).length },
  ];
  const selectMember = (id: string) => onSelectSubagent(id);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <header className="shrink-0 border-b border-line px-4 pb-2 pt-3">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="line-clamp-2 break-words text-ui font-semibold leading-5 text-ink">
              {board.goal.title || msg("Swarm 目标")}
            </h2>
            {board.goal.line && (
              <p className="mt-1 line-clamp-2 break-words text-ui-xs leading-5 text-muted">{board.goal.line}</p>
            )}
          </div>
          <SwarmMemberAvatars members={members} />
        </div>
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs text-subtle">
          <span>{msg("{count} 位成员", { count: members.length })}</span>
          <span aria-hidden="true">·</span>
          <span className="text-blue">{running} {msg("工作中")}</span>
          <span aria-hidden="true">·</span>
          <span className="text-warn">{waiting} {msg("等待消息")}</span>
          {ended > 0 && <><span aria-hidden="true">·</span><span className="text-ok">{ended} {msg("已结束")}</span></>}
        </div>
      </header>
      <div role="tablist" aria-label={msg("Swarm 导航")} className="flex shrink-0 items-center gap-1 border-b border-line px-3">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            id={`swarm-tab-${item.id}`}
            role="tab"
            aria-selected={activeTab === item.id}
            aria-controls={`swarm-panel-${item.id}`}
            onClick={() => setActiveTab(item.id)}
            className={`relative flex items-center gap-1.5 px-2.5 py-2.5 text-ui-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40 ${
              activeTab === item.id ? "font-medium text-ink" : "text-muted hover:text-ink"
            }`}
          >
            <span>{item.label}</span>
            <span className="text-ui-xs tabular-nums text-subtle">{item.count}</span>
            {activeTab === item.id && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-blue" />}
          </button>
        ))}
      </div>
      <div
        id={`swarm-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`swarm-tab-${activeTab}`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {activeTab === "members" ? (
          <MemberList board={board} members={members} now={now} onSelect={selectMember} />
        ) : activeTab === "board" ? (
          <BoardMessages board={board} membersByName={membersByName} tab={tab} />
        ) : (
          <TaskLanes board={board} membersByName={membersByName} onSelect={selectMember} tab={tab} />
        )}
      </div>
    </div>
  );
}
