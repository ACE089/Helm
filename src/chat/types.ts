import type { TurnPlan } from "./plan";
import type { RequestRetry } from "./retry";
import type { ComposerDraftSnapshot } from "./input-history";
import type { AcpConfigOption, AutoCompactOverride, CommandInfo, HistoryPreviewMessage, ImagePayload, InitResponse, QuestionField, SubagentSummary, UiMode } from "../bridge/types";
import type { HarnessId } from "../harness";
import type { AttachmentItem, DraftSegment } from "./composer-model";
import type { FinishedShellTask, ShellTask } from "./shell-tasks";
import type { SubagentEventKind, SubagentRecord } from "./subagents";

export type ToolStatus = "streaming" | "running" | "done" | "error" | "denied" | "interrupted";

export interface SubagentEntry {
  kind: "text" | "thinking" | "tool";
  text: string;
  toolName?: string;
  toolUseId?: string;
  command?: string;
}

export type Block =
  | ({ kind: "plan" } & TurnPlan)
  | { kind: "text"; text: string; itemId?: string; done?: boolean }
  | { kind: "other" }
  | { kind: "thinking"; text: string; done: boolean; startedAt: number; durationMs?: number }
  | {
      kind: "tool";
      id: string;
      name: string;
      input: Record<string, unknown>;
      inputJson: string;
      status: ToolStatus;
      result?: { text: string; isError: boolean };
      childCount: number;
      pluginTool?: boolean;
      subagentLog?: SubagentEntry[];
    }
  | {
      kind: "subagent";
      id: string;
      subagentId: string;
      action: SubagentEventKind;
      name: string;
      path?: string;
      role?: string;
      model?: string;
      effort?: string;
      detail?: string;
      timestampMs?: number;
    };

export interface UserImage extends ImagePayload {
  id: string;
}

export type Item =
  | {
      kind: "user";
      id: string;
      text: string;
      images: UserImage[];
      uuid?: string;
      timestamp?: number;
      inlineReply?: boolean;
      codexRevertId?: string;
      attachments?: AttachmentItem[];
      segments?: DraftSegment[];
    }
  | {
      kind: "assistant";
      id: string;
      messageId: string;
      acpMessageId?: string;
      acpItemId?: string;
      blocks: Block[];
      streamed: boolean;
      uuid?: string;
      timestamp?: number;
    }
  | {
      kind: "turn_end";
      retried?: boolean;
      id: string;
      durationMs: number;
      costUsd: number;
      inputTokens: number;
      cacheTokens: number;
      outputTokens: number;
      isError: boolean;
      interrupted?: boolean;
      text?: string;
    }
  | { kind: "notice"; id: string; level: "info" | "warn" | "error"; text: string; detail?: string; divider?: boolean; taskNotification?: true; task?: { id: string; name: string }; unsent?: ComposerDraftSnapshot };

export interface PermissionRequest {
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
  description?: string | null;
  decisionReason?: unknown;
  permissionSuggestions?: unknown;
  agentId?: string | null;
  acpOptions?: { optionId: string; name: string; kind: string }[];
  question?: { source: "claude" | "codex" | "acp"; fields: QuestionField[]; message?: string; blocking: boolean; asyncMessage: boolean };
}

export type ChatStatus = "idle" | "starting" | "running" | "exited";

export interface ContextUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  contextWindow: number;
  autoCompactWindow?: number;
  model?: string;
}

export interface SessionUsage {
  totalCostUsd: number;
  inputTokens: number;
  cacheTokens: number;
  outputTokens: number;
  turns: number;
}

export interface TokenSpeedStats {
  lastTps: number;
  lastOutputTokens: number;
  lastDurationMs: number;
  totalOutputTokens: number;
  totalDurationMs: number;
  samples: number;
}

export interface RateLimitWindow {
  key: string;
  /** Stable duration from the runtime, independent of localized display names. */
  window?: string;
  label: string;
  group: string;
  usedPercent: number;
  resetsAtMs?: number;
  status?: string;
  updatedAtMs: number;
}

export interface QuotaInfoGroup {
  name: string;
  description: string;
}

/** Last known account quota of one runtime. `fetchedAtMs` is the last success (0: none yet). */
export interface HarnessQuota {
  windows: RateLimitWindow[];
  infoGroups?: QuotaInfoGroup[];
  fetchedAtMs: number;
  triedAtMs?: number;
  loading?: boolean;
  error?: string;
}

export interface ChatState {
  retry?: RequestRetry;
  retried?: boolean;
  harness: HarnessId;
  acp?: AcpChatState;
  items: Item[];
  shellTasks: ShellTask[];
  finishedShellTasks?: FinishedShellTask[];
  subagents?: Record<string, SubagentRecord>;
  status: ChatStatus;
  sessionId?: string;
  cwd?: string;
  model?: string;
  cliMode: UiMode;
  pending: PermissionRequest[];
  init?: InitResponse;
  authRequired: boolean;
  truncatedHistory?: boolean;
  contextUsage?: ContextUsage;
  sessionUsage: SessionUsage;
  tokenSpeed?: TokenSpeedStats;
  stderrTail: string[];
  promptSuggestion?: string | null;
  interruptRequested?: boolean;
  syntheticInterruptedTurnEndId?: string | null;
  seq: number;
}

export interface AcpChatState {
  configOptions: AcpConfigOption[];
  commands: CommandInfo[];
  supportsImages: boolean;
  agentName?: string;
  agentVersion?: string;
  autoCompactOverride?: AutoCompactOverride;
  title?: string;
  replay?: {
    baseCount: number;
    items: Item[];
    subagents?: Record<string, SubagentRecord>;
    preview?: HistoryPreviewMessage[];
    pendingImageAnchor?: { userId: string; text: string; index: number; hasPath: boolean };
    tentativeFirstAnchor?: { userId: string; text: string };
  };
  optionalQuestions?: PermissionRequest[];
}

export type LocalAction =
  | { kind: "local_acp_replay" }
  | {
      kind: "local_user";
      text: string;
      images: UserImage[];
      attachments?: AttachmentItem[];
      segments?: DraftSegment[];
      timestamp?: number;
    }
  | { kind: "local_status"; status: ChatStatus }
  | { kind: "local_denied"; toolUseId: string }
  | { kind: "local_resolve"; requestId: string }
  | { kind: "local_notice"; level: "info" | "warn" | "error"; text: string }
  | { kind: "local_history"; sessionId: string; cwd: string; truncated: boolean; lines: Record<string, unknown>[] }
  | { kind: "local_mode"; mode: UiMode }
  | { kind: "local_auth"; authRequired: boolean }
  | { kind: "local_interrupt"; active?: boolean }
  | { kind: "local_cancel"; beforeSend?: boolean }
  | { kind: "local_rewind"; beforeItemId: string; sessionId?: string }
  | { kind: "local_subagents_sync"; summaries: SubagentSummary[] };
