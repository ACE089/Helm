import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import assert from "node:assert/strict";

export async function callRouter(config, name, args = {}) {
  const client = await connectRouter(config.mcpServers["helm-router"]);
  try {
    return await client.call(name, args);
  } finally {
    await client.close();
  }
}

export async function connectRouter(server) {
  const acp = server.args.includes("--helm-router-acp-mcp");
  const child = spawn(server.command, process.env.HELM_ROUTER_STDIO_TEST === "1"
    ? ["--exact", acp ? "router::tests::acp_stdio_process" : "router::tests::stdio_process", "--nocapture"] : server.args, {
    env: process.env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  async function rpc(id, method, params) {
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");
    while (true) {
      const line = await lines.next();
      assert(!line.done, "MCP helper exited before replying");
      const start = line.value.indexOf("{");
      if (start >= 0) {
        const reply = JSON.parse(line.value.slice(start));
        if (reply.id === id) {
          assert(!reply.error, JSON.stringify(reply.error));
          return reply.result;
        }
      }
    }
  }
  const exited = once(child, "exit");
  const close = () => {
    child.stdin.end();
    return exited;
  };
  try {
    await rpc(1, "initialize", {protocolVersion:"2025-03-26"});
    const {tools} = await rpc(2, "tools/list", {});
    assert.equal(tools.length, 12);
    assert(tools.some(tool => tool.name === "schedule_message"));
    let next = 3;
    return { close, call: (name, args = {}) => rpc(next++, "tools/call", { name, arguments: args }) };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function agyPolicy(executable, tool, conversationId, rootConversationId = conversationId) {
  const child = spawn(executable, process.env.HELM_ROUTER_STDIO_TEST === "1"
    ? ["--exact", "router::tests::agy_policy_process", "--nocapture"] : ["--helm-router-agy-policy"], {
    env:process.env,
    stdio:["pipe","pipe","inherit"],
  });
  child.stdin.end(JSON.stringify({hookEventName:"PreToolUse",conversationId,rootConversationId,toolCall:tool}));
  const lines = createInterface({input:child.stdout});
  for await (const line of lines) {
    const start = line.indexOf("{");
    if (start >= 0) return JSON.parse(line.slice(start)).decision;
  }
  throw new Error("Antigravity policy helper returned no decision");
}
