import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

export function readPluginSettings() {
  const values = JSON.parse(process.env.HELM_PLUGIN_SETTINGS ?? "{}");
  if (values === null || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("HELM_PLUGIN_SETTINGS must be a JSON object");
  }
  return values;
}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function promptText(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new RpcError(-32602, "Expected one or more prompt content blocks");
  }
  return blocks.map((block) => {
    if (block?.type === "text" && typeof block.text === "string") return block.text;
    if (block?.type === "resource_link" && typeof block.uri === "string") {
      return `Reference: ${block.uri}`;
    }
    throw new RpcError(-32602, "Only text and resource links are supported");
  }).join("\n");
}

export function serve({ agentInfo, onPrompt, subagents, plan = false, turnUsage = false, onUsageHistory, onQuota, updates }) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const sessions = new Map();
  const forms = new Map();
  let initialized = false;
  let closed = false;
  let canElicitForm = false;

  function send(message) {
    if (!closed) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  function getSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw new RpcError(-32602, "Unknown session ID");
    return session;
  }

  function emitSessionUpdate(sessionId, update) {
    send({ method: "session/update", params: { sessionId, update } });
  }

  async function dispatch(method, params) {
    if (method === "initialize") {
      if (params.protocolVersion !== 1) throw new RpcError(-32602, "This adapter requires ACP v1");
      initialized = true;
      canElicitForm = params.clientCapabilities?.elicitation?.form != null
        && typeof params.clientCapabilities.elicitation.form === "object";
      const supportsSubagents = Boolean(subagents);
      const usageHistory = typeof onUsageHistory === "function";
      const quota = typeof onQuota === "function";
      const supportsUpdates = typeof updates?.onCheck === "function";
      const canLoadSession = Boolean(supportsSubagents && typeof subagents?.onLoadSession === "function");
      const agentCapabilities = {
        loadSession: canLoadSession,
        sessionCapabilities: { close: {} },
        ...(supportsSubagents || plan || turnUsage || usageHistory || quota || supportsUpdates ? { _meta: { helm: {
          ...(supportsSubagents ? { subagents: true } : {}),
          ...(plan ? { plan: true } : {}),
          ...(turnUsage ? { turnUsage: true } : {}),
          ...(usageHistory ? { usageHistory: true } : {}),
          ...(quota ? { quota: true } : {}),
          ...(supportsUpdates ? { updates: {
            check: true,
            run: typeof updates.onRun === "function",
            changelog: typeof updates.onChangelog === "function",
          } } : {}),
        } } } : {}),
      };
      return {
        protocolVersion: 1,
        agentInfo,
        agentCapabilities,
        authMethods: [],
      };
    }
    if (!initialized) throw new RpcError(-32000, "Initialize ACP before opening a session");

    switch (method) {
      case "session/new": {
        if (typeof params.cwd !== "string" || params.cwd.length === 0) {
          throw new RpcError(-32602, "Expected a workspace directory");
        }
        if (params.mcpServers?.length) throw new RpcError(-32602, "MCP servers are unsupported");
        const sessionId = randomUUID();
        sessions.set(sessionId, { cwd: params.cwd, turn: null });
        return { sessionId };
      }
      case "session/prompt": {
        const { sessionId } = params;
        const session = getSession(sessionId);
        if (session.turn) throw new RpcError(-32000, "A turn is already in progress");
        const text = promptText(params.prompt);
        const turn = new AbortController();
        session.turn = turn;
        const activeTurn = () => !turn.signal.aborted && session.turn === turn;
        const cancelForms = () => {
          for (const [id, pending] of forms) {
            if (pending.turn !== turn) continue;
            forms.delete(id);
            pending.resolve({ action: "cancel" });
            send({ method: "$/cancel_request", params: { requestId: id } });
          }
        };
        turn.signal.addEventListener("abort", cancelForms, { once: true });
        try {
          const answer = await onPrompt({
            sessionId,
            cwd: session.cwd,
            text,
            signal: turn.signal,
            canElicitForm,
            elicitForm(message, requestedSchema) {
              if (!canElicitForm || !activeTurn()) return Promise.resolve({ action: "cancel" });
              const id = randomUUID();
              return new Promise((resolve, reject) => {
                forms.set(id, { turn, resolve, reject });
                send({ id, method: "elicitation/create", params: { sessionId, mode: "form", message, requestedSchema } });
              });
            },
            emitText(chunk) {
              if (!activeTurn() || typeof chunk !== "string" || !chunk) return;
              emitSessionUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: chunk },
              });
            },
            emitPlan(entries) {
              if (!activeTurn() || !plan || !Array.isArray(entries)) return;
              emitSessionUpdate(sessionId, { sessionUpdate: "plan", entries });
            },
            emitSubagentUpdate(payload) {
              if (!activeTurn() || !subagents || !payload || typeof payload !== "object") return;
              emitSessionUpdate(sessionId, { sessionUpdate: "subagent_update", ...payload });
            },
            emitSubagentSessionUpdate(subagentId, innerUpdate) {
              if (!activeTurn() || !subagents || typeof subagentId !== "string" || !innerUpdate || typeof innerUpdate !== "object") return;
              emitSessionUpdate(sessionId, { sessionUpdate: "subagent_session_update", subagentId, innerUpdate });
            },
          });
          const total = answer?.totalTokens;
          if (turnUsage && !turn.signal.aborted && Number.isSafeInteger(total) && total > 0) {
            return { stopReason: "end_turn", _meta: { helm: { turnUsage: { totalTokens: total } } } };
          }
          return { stopReason: turn.signal.aborted ? "cancelled" : "end_turn" };
        } catch (error) {
          if (turn.signal.aborted) return { stopReason: "cancelled" };
          throw error;
        } finally {
          turn.signal.removeEventListener("abort", cancelForms);
          cancelForms();
          session.turn = null;
        }
      }
      case "_helm/subagents/list": {
        if (!subagents || typeof subagents?.onList !== "function") {
          throw new RpcError(-32601, "Method not found");
        }
        const items = await subagents.onList(params);
        return { subagents: Array.isArray(items) ? items : [] };
      }
      case "_helm/usage/history": {
        if (typeof onUsageHistory !== "function") throw new RpcError(-32601, "Method not found");
        const { fromMs, toMs, bucketMs } = params;
        const found = await onUsageHistory({ fromMs, toMs, bucketMs });
        return { rows: Array.isArray(found?.rows) ? found.rows : [] };
      }
      case "_helm/usage/quota": {
        if (typeof onQuota !== "function") throw new RpcError(-32601, "Method not found");
        const found = await onQuota();
        return { groups: Array.isArray(found?.groups) ? found.groups : [] };
      }
      case "_helm/updates/check": {
        if (typeof updates?.onCheck !== "function") throw new RpcError(-32601, "Method not found");
        const checked = await updates.onCheck();
        return checked && typeof checked === "object" ? checked : {};
      }
      case "_helm/updates/run": {
        if (typeof updates?.onRun !== "function") throw new RpcError(-32601, "Method not found");
        const ran = await updates.onRun({
          targetVersion: typeof params.targetVersion === "string" ? params.targetVersion : null,
          noTimeout: Boolean(params.noTimeout),
          emitProgress(detail) {
            if (typeof detail === "string" && detail) {
              send({ method: "_helm/updates/progress", params: { detail } });
            }
          },
        });
        return ran && typeof ran === "object" ? ran : {};
      }
      case "_helm/updates/changelog": {
        if (typeof updates?.onChangelog !== "function") throw new RpcError(-32601, "Method not found");
        const log = await updates.onChangelog({
          targetVersion: typeof params.targetVersion === "string" ? params.targetVersion : null,
        });
        return log && typeof log === "object" ? log : {};
      }
      case "session/load": {
        if (!subagents || typeof subagents?.onLoadSession !== "function") {
          throw new RpcError(-32601, "Method not found");
        }
        const loaded = await subagents.onLoadSession({
          ...params,
          emitUpdate(update) {
            if (typeof params.sessionId === "string" && update && typeof update === "object") {
              emitSessionUpdate(params.sessionId, update);
            }
          },
        });
        return loaded && typeof loaded === "object" ? loaded : {};
      }
      case "session/cancel":
        getSession(params.sessionId).turn?.abort();
        return {};
      case "session/close":
        getSession(params.sessionId).turn?.abort();
        sessions.delete(params.sessionId);
        return {};
      default:
        throw new RpcError(-32601, "Method not found");
    }
  }

  async function handle(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (message?.jsonrpc === "2.0" && !("method" in message) && "id" in message && ("result" in message || "error" in message)) {
      const pending = forms.get(message.id);
      if (!pending) return;
      forms.delete(message.id);
      if (message.error) pending.reject(new RpcError(message.error.code, message.error.message));
      else pending.resolve(message.result);
      return;
    }
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") {
      send({ id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const { id, method, params = {} } = message;
    try {
      if (params === null || typeof params !== "object" || Array.isArray(params)) {
        throw new RpcError(-32602, "Expected params to be an object");
      }
      const result = await dispatch(method, params);
      if (id !== undefined) send({ id, result });
    } catch (error) {
      if (!(error instanceof RpcError)) process.stderr.write(`Adapter error: ${String(error)}\n`);
      if (id !== undefined) {
        send({ id, error: error instanceof RpcError
          ? { code: error.code, message: error.message }
          : { code: -32603, message: "Adapter failed to run the CLI" } });
      }
    }
  }

  function shutdown() {
    closed = true;
    for (const session of sessions.values()) session.turn?.abort();
    sessions.clear();
  }

  // Dispatch lines independently so a cancellation can interrupt a prompt.
  input.on("line", handle);
  input.on("close", shutdown);
  process.once("SIGTERM", () => {
    input.close();
    process.stdin.destroy();
  });
}
