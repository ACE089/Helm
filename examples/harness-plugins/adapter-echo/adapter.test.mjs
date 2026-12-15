import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("starts from the manifest, streams CLI output, and cancels a turn", { timeout: 5000 }, async (t) => {
  const root = new URL("./", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("manifest.json", root), "utf8"));
  const cwd = await mkdtemp(join(tmpdir(), "helm-echo-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const child = spawn(manifest.runtime.command, manifest.runtime.args.map((arg) => fileURLToPath(new URL(arg, root))), {
    cwd,
    env: {
      ...process.env,
      HELM_HARNESS_PLUGIN_ID: manifest.id,
      HELM_PLUGIN_ROOT: fileURLToPath(root),
      HELM_PLUGIN_SETTINGS: JSON.stringify({ prefix: "Test", uppercase: true, punctuation: "!" }),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  t.after(async () => { child.stdin.end(); await closed; });

  const output = createInterface({ input: child.stdout });
  const updates = [];
  const pending = new Map();
  let nextChunk;
  let id = 0;
  output.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "session/update") {
      updates.push(message.params);
      nextChunk?.();
      nextChunk = undefined;
      return;
    }
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  function send(method, params, id) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
  }
  function request(method, params) {
    return new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      send(method, params, id);
    });
  }

  assert.equal((await request("initialize", { protocolVersion: 2 })).error.code, -32602);
  const hello = await request("initialize", { protocolVersion: 1, _meta: { helm: { apiVersion: "1.0.0" } } });
  assert.equal(hello.result.protocolVersion, 1);
  assert.equal(hello.result.agentCapabilities.loadSession, false);
  const session = await request("session/new", { cwd, mcpServers: [] });
  const { sessionId } = session.result;
  const prompt = (text) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  assert.equal((await prompt("你好 example")).result.stopReason, "end_turn");
  assert.ok(updates.every((update) => update.sessionId === sessionId));
  assert.equal(updates.map(({ update }) => update.content.text).join(""), "Test · 你好 EXAMPLE!");

  const firstChunk = new Promise((resolve) => { nextChunk = resolve; });
  const unfinished = prompt("wait-for-cancel");
  await firstChunk;
  assert.equal((await prompt("concurrent turn")).error.code, -32000);
  send("session/cancel", { sessionId });
  assert.equal((await unfinished).result.stopReason, "cancelled");
  assert.equal((await prompt("next turn")).result.stopReason, "end_turn");
  assert.equal((await request("session/list", { cwd })).error.code, -32601);
  assert.deepEqual((await request("session/close", { sessionId })).result, {});
  assert.equal((await prompt("closed")).error.code, -32602);

  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});
