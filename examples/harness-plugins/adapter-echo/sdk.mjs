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

export function serve({ agentInfo, onPrompt }) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const sessions = new Map();
  let initialized = false;
  let closed = false;

  function send(message) {
    if (!closed) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  function getSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw new RpcError(-32602, "Unknown session ID");
    return session;
  }

  async function dispatch(method, params) {
    if (method === "initialize") {
      if (params.protocolVersion !== 1) throw new RpcError(-32602, "This adapter requires ACP v1");
      initialized = true;
      return {
        protocolVersion: 1,
        agentInfo,
        agentCapabilities: { loadSession: false, sessionCapabilities: { close: {} } },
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
        try {
          await onPrompt({
            sessionId,
            cwd: session.cwd,
            text,
            signal: turn.signal,
            emitText(chunk) {
              if (turn.signal.aborted || session.turn !== turn || typeof chunk !== "string" || !chunk) return;
              send({
                method: "session/update",
                params: {
                  sessionId,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
                },
              });
            },
          });
          return { stopReason: turn.signal.aborted ? "cancelled" : "end_turn" };
        } catch (error) {
          if (turn.signal.aborted) return { stopReason: "cancelled" };
          throw error;
        } finally {
          session.turn = null;
        }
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
