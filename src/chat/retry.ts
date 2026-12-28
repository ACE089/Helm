import type { SessionEvent } from "../bridge/types";
import { msg } from "../locale";
import type { LocalAction } from "./types";

export interface RequestRetry {
  recovered?: boolean;
  attempt?: number;
  limit?: number;
  status?: number;
  retryAt?: number;
  reason?: "connection" | "busy";
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// Only read retry signals from the transport. Tool results, prompts and model
// output may themselves contain API errors or examples of reconnect messages.
export function requestRetry(event: SessionEvent | LocalAction, now: number): RequestRetry | undefined {
  let data: Record<string, unknown>;
  if (event.kind === "cli") {
    data = event.value;
    if (data.type !== "system" || data.subtype !== "api_retry" || data.parent_tool_use_id != null) return;
  } else if (event.kind === "acp_update") {
    if (!event.update || typeof event.update !== "object") return;
    data = event.update as Record<string, unknown>;
    if (data.sessionUpdate !== "api_retry" && data.sessionUpdate !== "retry" &&
        !(data.sessionUpdate === "status_update" && data.status === "retrying")) return;
  } else if (event.kind === "stderr") {
    const line = event.line.slice(0, 1024).replace(/\x1b\[[\d;]*m/g, "");
    const signal = /\b(?:retrying (?:request|connection)|reconnecting|stream disconnected before completion.*?retrying|api error \(attempt (\d+)\):)/i.exec(line);
    if (!signal) return;
    const counts = /\b(\d+)\s*\/\s*(\d+)\b/.exec(line.slice(signal.index));
    data = { attempt: Number(signal[1] ?? counts?.[1]), maxAttempts: Number(counts?.[2]), error: line };
  } else return;

  const attempt = positive(data.attempt);
  const limit = positive(data.max_retries ?? data.max_attempts ?? data.maxAttempts);
  const delay = positive(data.retry_delay_ms ?? data.retryDelayMs);
  const status = positive(data.error_status ?? data.statusCode);
  const error = typeof data.error === "string" ? data.error : "";
  const reason = status === 429 || status === 503 || status === 529 || /overloaded|rate_limit/.test(error)
    ? "busy" : /connection|timeout|timed out|network|reconnect|disconnected|unexpected eof/i.test(error)
      ? "connection" : undefined;
  return {
    ...(data.recovered === true ? { recovered: true } : {}),
    attempt, limit: limit && attempt && limit >= attempt ? limit : undefined,
    retryAt: delay && delay <= 86_400_000 ? now + delay : undefined,
    status: status && status >= 400 && status <= 599 ? status : undefined,
    reason,
  };
}

export function retryLabel(retry: RequestRetry, now?: number): string {
  const { attempt, limit, reason, status, retryAt } = retry;
  const seconds = now && retryAt ? Math.ceil((retryAt - now) / 1000) : 0;
  return [
    reason === "busy" ? msg("模型服务繁忙") : reason === "connection" ? msg("连接中断") : null,
    status ? `HTTP ${status}` : null,
    seconds > 0 ? msg("{seconds} 秒后重试", { seconds }) : msg("正在重试请求"),
    attempt && (limit ? `${attempt}/${limit}` : msg("第 {count} 次", { count: attempt })),
  ].filter(Boolean).join(" · ");
}
