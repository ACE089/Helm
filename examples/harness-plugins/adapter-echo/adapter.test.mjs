import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("form requests route replies, cancel and unsupported capability", { timeout: 5000 }, async (t) => {
  const sdk = new URL("sdk.mjs", import.meta.url).href;
  const script = `
    import { serve } from ${JSON.stringify(sdk)};
    serve({ agentInfo: { name: "test", version: "1" }, async onPrompt({ text, canElicitForm, elicitForm, emitText }) {
      const result = await elicitForm("Choose", { type: "object", properties: { flag: { type: "boolean" } } });
      emitText(JSON.stringify({ canElicitForm, action: result.action }));
    } });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  t.after(async () => { child.stdin.end(); await closed; });
  const queued = [];
  let wake;
  createInterface({ input: child.stdout }).on("line", line => { queued.push(JSON.parse(line)); wake?.(); wake = undefined; });
  async function next() {
    while (!queued.length) await new Promise(resolve => { wake = resolve; });
    return queued.shift();
  }
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } } });
  assert.equal((await next()).id, 1);
  send({ id: 2, method: "session/new", params: { cwd: "/path/to/workspace" } });
  const sessionId = (await next()).result.sessionId;
  const prompt = id => send({ id, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "go" }] } });
  prompt(3);
  const form = await next();
  assert.equal(form.method, "elicitation/create");
  send({ id: form.id, result: { action: "accept", content: { flag: false } } });
  assert.match((await next()).params.update.content.text, /"action":"accept"/);
  assert.equal((await next()).result.stopReason, "end_turn");
  prompt(4);
  const cancelled = await next();
  send({ method: "session/cancel", params: { sessionId } });
  assert.equal((await next()).params.requestId, cancelled.id);
  assert.equal((await next()).result.stopReason, "cancelled");
  send({ id: cancelled.id, result: { action: "cancel" } });
  send({ id: 5, method: "initialize", params: { protocolVersion: 1 } });
  assert.equal((await next()).id, 5);
  prompt(6);
  assert.match((await next()).params.update.content.text, /"canElicitForm":false/);
  assert.equal((await next()).result.stopReason, "end_turn");
});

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

test("supports optional chat.subagents and chat.plan capabilities in sdk", { timeout: 5000 }, async (t) => {
  const root = new URL("./", import.meta.url);
  const sdkUrl = new URL("sdk.mjs", root).href;
  const cwd = await mkdtemp(join(tmpdir(), "helm-subagent-sdk-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const scriptPath = join(cwd, "subagent-adapter.mjs");
  await writeFile(scriptPath, `
import { serve } from ${JSON.stringify(sdkUrl)};

serve({
  agentInfo: { name: "subagent-sdk-test", version: "1.0.0" },
  plan: true,
  subagents: {
    async onList({ sessionId }) {
      return [{ id: "worker-1", sessionId: "worker-session-1", name: "Worker", status: "completed", inspectable: true, parentSessionId: sessionId }];
    },
    async onLoadSession({ emitUpdate }) {
      emitUpdate({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "child task" } });
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child reply" } });
      return { models: { currentModelId: "demo-model" } };
    },
  },
  async onPrompt({ text, emitPlan, emitSubagentUpdate, emitSubagentSessionUpdate, emitText }) {
    emitSubagentUpdate({ eventId: "ev-1", subagentId: "worker-1", sessionId: "worker-session-1", action: "started", status: "running", name: "Worker", inspectable: true });
    emitSubagentSessionUpdate("worker-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working on " + text } });
    emitSubagentUpdate({ eventId: "ev-2", subagentId: "worker-1", sessionId: "worker-session-1", action: "completed", status: "completed", name: "Worker", inspectable: true });
    emitText("done");
    emitPlan([{ content: "Review", status: "completed", priority: "medium" }]);
    emitPlan([]);
  },
});
`, "utf8");

  const child = spawn(process.execPath, [scriptPath], { cwd, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  t.after(async () => { child.stdin.end(); await closed; });

  const output = createInterface({ input: child.stdout });
  const updates = [];
  const pending = new Map();
  let id = 0;
  output.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "session/update") {
      updates.push(message.params);
      return;
    }
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  function request(method, params) {
    return new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
    });
  }

  const hello = await request("initialize", { protocolVersion: 1, _meta: { helm: { apiVersion: "1.2.0" } } });
  assert.equal(hello.result.agentCapabilities.loadSession, true);
  assert.equal(hello.result.agentCapabilities._meta.helm.subagents, true);
  assert.equal(hello.result.agentCapabilities._meta.helm.plan, true);

  const { result: { sessionId } } = await request("session/new", { cwd, mcpServers: [] });
  assert.equal((await request("session/prompt", { sessionId, prompt: [{ type: "text", text: "check" }] })).result.stopReason, "end_turn");

  const sessionUpdates = updates.filter((u) => u.sessionId === sessionId).map((u) => u.update);
  assert.equal(sessionUpdates[0].sessionUpdate, "subagent_update");
  assert.equal(sessionUpdates[0].action, "started");
  assert.equal(sessionUpdates[1].sessionUpdate, "subagent_session_update");
  assert.equal(sessionUpdates[1].innerUpdate.content.text, "working on check");
  assert.equal(sessionUpdates[2].action, "completed");
  assert.equal(sessionUpdates[3].content.text, "done");
  assert.deepEqual(sessionUpdates[4], { sessionUpdate: "plan", entries: [{ content: "Review", status: "completed", priority: "medium" }] });
  assert.deepEqual(sessionUpdates[5], { sessionUpdate: "plan", entries: [] });

  const listRes = await request("_helm/subagents/list", { sessionId, cwd });
  assert.equal(listRes.result.subagents.length, 1);
  assert.equal(listRes.result.subagents[0].name, "Worker");

  const loadRes = await request("session/load", { sessionId: "worker-session-1", cwd, mcpServers: [], _meta: { helm: { subagentReadOnly: true } } });
  assert.equal(loadRes.result.models.currentModelId, "demo-model");
  const childReplay = updates.filter((u) => u.sessionId === "worker-session-1").map((u) => u.update);
  assert.equal(childReplay.length, 2);
  assert.equal(childReplay[0].sessionUpdate, "user_message_chunk");
  assert.equal(childReplay[1].content.text, "child reply");

  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test("sdk reports turn usage and usage history only when opted in", { timeout: 5000 }, async (t) => {
  const sdkUrl = new URL("sdk.mjs", import.meta.url).href;
  const cwd = await mkdtemp(join(tmpdir(), "helm-usage-sdk-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  async function run(options) {
    const scriptPath = join(cwd, `usage-${Math.random().toString(16).slice(2)}.mjs`);
    await writeFile(scriptPath, `
import { serve } from ${JSON.stringify(sdkUrl)};
serve({
  agentInfo: { name: "usage-sdk-test", version: "1.0.0" },
  ${options}
});
`, "utf8");
    const child = spawn(process.execPath, [scriptPath], { cwd, stdio: ["pipe", "pipe", "inherit"] });
    const closed = once(child, "close");
    t.after(async () => { child.stdin.end(); await closed; });
    const pending = new Map();
    let id = 0;
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    });
    return (method, params) => new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
    });
  }

  const optedIn = await run(`
  turnUsage: true,
  async onPrompt() { return { totalTokens: 42 }; },
  async onUsageHistory({ fromMs, toMs, bucketMs }) { return { rows: [{ at: fromMs, tokens: bucketMs / 900000 }] }; },`);
  const hello = await optedIn("initialize", { protocolVersion: 1 });
  assert.equal(hello.result.agentCapabilities._meta.helm.turnUsage, true);
  assert.equal(hello.result.agentCapabilities._meta.helm.usageHistory, true);
  const { result: { sessionId } } = await optedIn("session/new", { cwd, mcpServers: [] });
  const done = await optedIn("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }] });
  assert.deepEqual(done.result._meta.helm.turnUsage, { totalTokens: 42 });
  const history = await optedIn("_helm/usage/history", { fromMs: 900000, toMs: 1800000, bucketMs: 900000 });
  assert.deepEqual(history.result, { rows: [{ at: 900000, tokens: 1 }] });

  const plain = await run(`async onPrompt() { return { totalTokens: 42 }; },`);
  const plainHello = await plain("initialize", { protocolVersion: 1 });
  assert.equal(plainHello.result.agentCapabilities._meta, undefined);
  const plainSession = (await plain("session/new", { cwd, mcpServers: [] })).result.sessionId;
  const plainDone = await plain("session/prompt", { sessionId: plainSession, prompt: [{ type: "text", text: "x" }] });
  assert.deepEqual(plainDone.result, { stopReason: "end_turn" });
  assert.equal((await plain("_helm/usage/history", {})).error.code, -32601);
});

test("sdk exposes updates check, optional run with progress, and optional changelog", { timeout: 5000 }, async (t) => {
  const sdkUrl = new URL("sdk.mjs", import.meta.url).href;
  const cwd = await mkdtemp(join(tmpdir(), "helm-updates-sdk-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  async function spawnAdapter(options) {
    const scriptPath = join(cwd, `updates-${Math.random().toString(16).slice(2)}.mjs`);
    await writeFile(scriptPath, `
import { serve } from ${JSON.stringify(sdkUrl)};
serve({
  agentInfo: { name: "updates-sdk-test", version: "1.0.0" },
  async onPrompt() {},
  ${options}
});
`, "utf8");
    const child = spawn(process.execPath, [scriptPath], { cwd, stdio: ["pipe", "pipe", "inherit"] });
    const closed = once(child, "close");
    t.after(async () => { child.stdin.end(); await closed; });
    const pending = new Map();
    const notifications = [];
    let id = 0;
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method && message.id === undefined) {
        notifications.push(message);
        return;
      }
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    });
    const request = (method, params) => new Promise((resolve) => {
      id += 1;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
    });
    return { request, notifications };
  }

  const checkOnly = await spawnAdapter(`
  updates: {
    async onCheck() {
      return { currentVersion: "1.0.0", latestVersion: "1.2.0", releaseUrl: "https://example.com/releases" };
    },
  },`);
  const checkOnlyHello = await checkOnly.request("initialize", { protocolVersion: 1 });
  assert.deepEqual(checkOnlyHello.result.agentCapabilities._meta.helm.updates, {
    check: true,
    run: false,
    changelog: false,
  });
  const checked = await checkOnly.request("_helm/updates/check", {});
  assert.equal(checked.result.latestVersion, "1.2.0");
  assert.equal((await checkOnly.request("_helm/updates/run", {})).error.code, -32601);
  assert.equal((await checkOnly.request("_helm/updates/changelog", {})).error.code, -32601);

  const full = await spawnAdapter(`
  updates: {
    async onCheck() {
      return { currentVersion: "1.0.0", latestVersion: "2.0.0", releaseUrl: "https://example.com/releases" };
    },
    async onRun({ targetVersion, noTimeout, emitProgress }) {
      emitProgress("Installing " + targetVersion + (noTimeout ? " (no timeout)" : ""));
      return { success: true };
    },
    async onChangelog({ targetVersion }) {
      return { version: targetVersion, notes: "- Improved speed", releaseUrl: "https://example.com/v2" };
    },
  },`);
  const fullHello = await full.request("initialize", { protocolVersion: 1 });
  assert.deepEqual(fullHello.result.agentCapabilities._meta.helm.updates, {
    check: true,
    run: true,
    changelog: true,
  });
  const ran = await full.request("_helm/updates/run", { targetVersion: "2.0.0", noTimeout: true });
  assert.deepEqual(ran.result, { success: true });
  assert.deepEqual(full.notifications, [
    { jsonrpc: "2.0", method: "_helm/updates/progress", params: { detail: "Installing 2.0.0 (no timeout)" } },
  ]);
  const log = await full.request("_helm/updates/changelog", { targetVersion: "2.0.0" });
  assert.equal(log.result.notes, "- Improved speed");
});
