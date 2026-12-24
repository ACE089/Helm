import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../skills/antigravity-subagent/scripts/agy-runner.mjs', import.meta.url));
const conversation = '01234567-89ab-cdef-0123-456789abcdef';
const capability = 'mock-capability-for-testing';
const mock = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const id = '${conversation}';
if (args[0] === 'models') {
  process.stdout.write('Available models:\\nspinner\\rgemini-helium-high  Gemini Helium (High)\\ngemini-4-neon-xhigh  Gemini Neon (XHigh)\\ngemini-4-neon-high  Gemini Neon (High)\\ngemini-4-carbon-max  Gemini Carbon (Max)\\ngemini-4-carbon-xhigh  Gemini Carbon (XHigh)\\ngemini-pro-orchestrator-neon  Orchestrator (Neon)\\n');
  process.exit(0);
}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (text) => { input += text; });
process.stdin.on('end', () => {
  const prompt = JSON.parse(input).message.content;
  fs.writeFileSync('record.json', JSON.stringify({ args, input, env: process.env }));
  const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
  const sendStep = (step) => send({ event: 'step_update', step_update: { conversation_id: id, ...step } });
  const sendResult = (result) => send({ event: 'result', result: { conversation_id: id, ...result } });
  if (prompt === 'simulate-auth-error') {
    console.error('authentication required: raw-secret-log');
    sendResult({ status: 'ERROR', error: 'authentication required: raw-error-secret' });
    process.exitCode = 1;
    return;
  }
  console.error('private-stderr-trace');
  send({ event: 'init', conversation_id: id, init: { cwd: 'private-cwd', tools: ['private-tool-list'] } });
  sendStep({ step_index: 0, state: 'DONE', step_type: 'user_input', text_delta: 'private-prompt' });
  sendStep({ step_index: 1, state: 'DONE', step_type: 'agent_thought', text_delta: 'private-reasoning' });
  sendStep({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: 'private-command', output: 'private-output' } });
  if (prompt === 'simulate-long-running') {
    process.on('SIGTERM', () => {
      fs.writeFileSync('terminated', 'yes');
      process.exit(0);
    });
    setInterval(() => {}, 1000);
    return;
  }
  sendStep({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command' });
  sendStep({ step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Progress token=split-' });
  sendStep({ step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'secret-credential' });
  const response = prompt === 'simulate-long-summary' ? '界'.repeat(65536) : 'Completed sample work. ' + prompt + ' API_KEY=literal-secret-value';
  sendResult({ status: 'SUCCESS', response });
});
`;

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'agy-runner-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'agy'), mock, { mode: 0o700 });
  const path = [cwd, dirname(process.execPath)].join(delimiter);
  const env = {
    PATH: path, HOME: cwd, LANG: 'mock-parent-locale',
    HTTP_PROXY: 'http://proxy.example.com', https_proxy: 'mock-proxy-value',
    ANTHROPIC_API_KEY: 'mock-parent-provider-key', ANTHROPIC_AUTH_TOKEN: 'mock-parent-auth',
    CLAUDE_GUARD_TOKEN: 'mock-guard-token', SSL_CERT_FILE: 'mock-parent-ca-path',
  };
  return {
    cwd, path, env,
    record: async () => JSON.parse(await readFile(join(cwd, 'record.json'), 'utf8')),
    run(args, options = {}) {
      const child = spawn(process.execPath, [runner, ...args], {
        cwd, env: { ...env, ...options.env }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      t.after(() => { child.kill(); });
      child.stdin.end(options.input);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      return new Promise((resolve, reject) => {
        child.once('error', reject);
        child.on('close', (code) => {
          try { resolve({ code, stdout, stderr, result: JSON.parse(stdout) }); } catch (error) { reject(error); }
        });
      });
    },
  };
}

async function bridgeFor(t, fixture, { bypass = false, supportsTaskMessage, onProgress, batches } = {}) {
  const path = join(fixture.cwd, 's');
  const events = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const lines = createInterface({ input: socket });
    lines.on('line', (line) => {
      const event = JSON.parse(line);
      events.push(event);
      if (event.type === 'hello') {
        if (event.token !== capability) {
          socket.end();
          return;
        }
        const ready = `${JSON.stringify({
          type: 'ready', bypass, supportsTaskMessage, home: fixture.cwd, path: fixture.path,
          batches: event.operation === 'images' ? batches : undefined,
          env: { LANG: 'mock-helm-locale', HTTP_PROXY: 'forbidden-value' },
        })}\n`;
        if (event.operation === 'models' || event.operation === 'images') socket.end(ready);
        else socket.write(ready);
      }
      if (event.type === 'progress') onProgress?.(event, socket);
    });
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(path, resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { events, env: { HELM_ANTIGRAVITY_SOCKET: path, HELM_ANTIGRAVITY_CAPABILITY: capability } };
}

test('runs standalone with Helium high and an isolated process environment', { timeout: 8000 }, async (t) => {
  const fixture = await setup(t);
  const prompt = 'Do the sample work.\nKeep it small.';
  const { code, stderr, result } = await fixture.run(['run', '--prompt-stdin'], { input: prompt });
  const record = await fixture.record();
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.deepEqual(result, { status: 'completed', summary: 'Completed sample work. [task prompt] API_KEY=[redacted]', conversationId: conversation });
  assert.deepEqual(record.args, ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'gemini-helium-high']);
  assert.equal(JSON.parse(record.input).message.content, prompt);
  for (const key of Object.keys(fixture.env).filter((key) => !['PATH', 'HOME', 'LANG'].includes(key))) {
    assert.equal(record.env[key], undefined, key);
  }
});

test('blocks sandboxed delegation before registering a run or starting agy when session storage is read-only', async (t) => {
  if (process.getuid?.() === 0) return t.skip('Root can write to read-only directories');
  const fixture = await setup(t);
  const bridge = await bridgeFor(t, fixture);
  const env = { ...bridge.env, CODEX_SANDBOX: 'seatbelt' };
  const sessions = join(fixture.cwd, '.gemini', 'antigravity-cli', 'conversations');
  await mkdir(sessions, { recursive: true });
  await chmod(sessions, 0o500);
  const models = await fixture.run(['models'], { env });
  assert.equal(models.code, 0);
  for (const args of [['run'], ['resume', '--conversation-id', conversation]]) {
    const response = await fixture.run([...args, '--prompt', 'Sample task'], { env });
    assert.equal(response.code, 1);
    assert.match(response.result.error, /session storage.*before launch/i);
    assert.equal(response.result.conversationId, undefined);
    assert.ok(!response.stdout.includes(fixture.cwd));
  }
  assert.deepEqual(bridge.events.map(event => event.operation), ['models']);
  await assert.rejects(fixture.record(), { code: 'ENOENT' });
  await chmod(sessions, 0o700);
  assert.equal((await fixture.run(['run', '--prompt', 'Sample task'], { env })).code, 0);
});

test('allows sandboxed first use when the session directory can be created', async (t) => {
  const fixture = await setup(t);
  const env = { CODEX_SANDBOX: 'seatbelt' };
  const response = await fixture.run(['run', '--prompt', 'Sample task'], { env });
  assert.equal(response.code, 0);
  assert.equal((await fixture.record()).env.CODEX_SANDBOX, undefined);
});

test('reports public steps and the result through the authenticated Helm bridge', { timeout: 8000 }, async (t) => {
  const fixture = await setup(t);
  const bridge = await bridgeFor(t, fixture, { bypass: true });
  const response = await fixture.run(['run', '--run-id', 'sample-run', '--name', 'Sample task', '--prompt=Do the sample work.'], { env: bridge.env });
  const record = await fixture.record();
  assert.equal(response.code, 0);
  assert.equal(record.env.LANG, 'mock-helm-locale');
  assert.equal(record.env.HTTP_PROXY, undefined);
  assert.equal(record.env.HELM_ANTIGRAVITY_SOCKET, undefined);
  assert.equal(record.env.HELM_ANTIGRAVITY_CAPABILITY, undefined);
  assert.ok(record.args.includes('--dangerously-skip-permissions'));
  const [hello, started, ...events] = bridge.events;
  assert.equal(hello.runId, 'sample-run');
  assert.equal(hello.name, 'Sample task');
  assert.equal(hello.model, 'gemini-helium-high');
  assert.equal(hello.effort, 'high');
  assert.deepEqual(started, { type: 'started', conversationId: conversation });
  assert.deepEqual(events, [
    { type: 'progress', activity: 'tool', stepIndex: 2, status: 'running', toolName: 'run_command' },
    { type: 'progress', activity: 'tool', stepIndex: 2, status: 'completed', toolName: 'run_command' },
    { type: 'progress', activity: 'working', stepIndex: 3, status: 'completed', text: 'Progress token=[redacted]' },
    { type: 'finished', status: 'completed', conversationId: conversation, summary: response.result.summary },
  ]);
  assert.doesNotMatch(JSON.stringify(bridge.events), /private-|secret-credential|Do the sample work/);
});

test('shares only a bounded redacted task message on start when the host opts in', async (t) => {
  const fixture = await setup(t);
  const bridge = await bridgeFor(t, fixture, { supportsTaskMessage: true });
  const input = 'Check the report.\nAPI_KEY=sample-value mock-parent-provider-key\n' + '"'.repeat(7000);
  const response = await fixture.run(['resume', '--conversation-id', conversation, '--prompt-stdin'], {
    input, env: bridge.env,
  });
  assert.equal(response.code, 0);
  assert.equal(JSON.parse((await fixture.record()).input).message.content, input);
  const [hello, started, ...rest] = bridge.events;
  assert.match(started.taskMessage, /^Check the report\.\nAPI_KEY=\[redacted\] \[redacted\]\n"+…$/);
  assert.ok(Buffer.byteLength(JSON.stringify(started)) < 8192);
  assert.doesNotMatch(JSON.stringify(bridge.events), /sample-value|mock-parent-provider-key|private-/);
  assert.doesNotMatch(JSON.stringify([hello, rest, response.result]), /Check the report/);
});

test('previews available models, chooses the highest advertised effort, and preserves explicit resume IDs', { timeout: 8000 }, async (t) => {
  const fixture = await setup(t);
  const bridge = await bridgeFor(t, fixture);
  const options = { env: bridge.env };
  const models = await fixture.run(['models'], options);
  assert.deepEqual(models.result.models[0], { id: 'gemini-helium-high', family: 'gemini-helium', effort: 'high' });
  const resumed = await fixture.run([
    'resume', '--conversation-id', conversation, '--model', 'gemini-4-carousel', '--effort', 'highest', '--prompt', 'Run more work.',
  ], options);
  assert.equal(resumed.code, 1);
  const max = await fixture.run(['resume', '--conversation-id', conversation, '--model', 'gemini-4-carbon', '--effort', 'highest', '--prompt', 'Run more work.'], options);
  assert.equal(max.result.conversationId, conversation);
  const maxArgs = (await fixture.record()).args;
  assert.deepEqual(maxArgs.slice(4), ['--conversation', conversation, '--model', 'gemini-4-carbon-max']);
  const xhigh = await fixture.run(['run', '--model', 'gemini-4-neon', '--effort', 'highest', '--prompt', 'Run more work.'], options);
  assert.equal(xhigh.code, 0);
  assert.deepEqual((await fixture.record()).args.slice(4), ['--model', 'gemini-4-neon-xhigh']);
  const orchestrator = await fixture.run(['run', '--model', 'gemini-pro-orchestrator-neon', '--effort', 'high', '--prompt', 'Run more work.'], options);
  assert.equal(orchestrator.code, 0);
  assert.deepEqual((await fixture.record()).args.slice(4), ['--model', 'gemini-pro-orchestrator-neon']);
  const retained = await fixture.run(['resume', '--conversation-id', conversation, '--prompt', 'Run more work.'], options);
  assert.equal(retained.code, 0);
  assert.deepEqual((await fixture.record()).args.slice(4), ['--conversation', conversation]);
});

test('fails closed when bridge authentication is incomplete or rejected', { timeout: 8000 }, async (t) => {
  const fixture = await setup(t);
  const bridge = await bridgeFor(t, fixture);
  const args = ['run', '--prompt', 'Run sample work.'];
  for (const env of [
    { HELM_ANTIGRAVITY_CAPABILITY: capability },
    { ...bridge.env, HELM_ANTIGRAVITY_CAPABILITY: 'wrong-capability' },
  ]) {
    const response = await fixture.run(args, { env });
    assert.equal(response.code, 1);
    assert.match(response.result.error, /bridge is unavailable/);
    await assert.rejects(fixture.record(), { code: 'ENOENT' });
  }
});

test('cancels the running process when Helm closes the bridge', { timeout: 8000 }, async (t) => {
  const fixture = await setup(t);
  const bridge = await bridgeFor(t, fixture, { bypass: true, onProgress: (_, socket) => socket.end() });
  const response = await fixture.run(['run', '--prompt', 'simulate-long-running'], { env: bridge.env });
  assert.equal(response.code, 130);
  assert.equal(response.result.status, 'interrupted');
  assert.equal(response.result.conversationId, conversation);
  assert.equal(await readFile(join(fixture.cwd, 'terminated'), 'utf8'), 'yes');
});

test('suppresses raw failure diagnostics and marks UTF-8 summary truncation', { timeout: 8000 }, async (t) => {
  const fixture = await setup(t);
  const failure = await fixture.run(['run', '--prompt', 'simulate-auth-error']);
  assert.equal(failure.code, 1);
  assert.deepEqual(failure.result, { status: 'failed', error: 'Antigravity needs an active CLI sign-in.', conversationId: conversation });
  assert.equal(failure.stderr, '');
  assert.doesNotMatch(failure.stdout, /raw-.*secret/);
  const success = await fixture.run(['run', '--prompt', 'simulate-long-summary']);
  assert.equal(success.code, 0);
  assert.ok(Buffer.byteLength(success.result.summary) <= 2048);
  assert.match(success.result.summary, /^界+…$/);
});

test('standalone image lookup finishes normally without launching agy or requiring storage', async (t) => {
  const fixture = await setup(t);
  const lookup = await fixture.run(['images'], { env: { CODEX_SANDBOX: 'seatbelt' } });
  assert.equal(lookup.code, 0);
  assert.equal(lookup.stderr, '');
  assert.deepEqual(lookup.result, { status: 'completed', supported: false, batches: [] });
  await assert.rejects(fixture.record(), { code: 'ENOENT' });
  assert.equal((await fixture.run(['run', '--prompt', 'Continue with text'])).code, 0);
});

test('image lookup distinguishes an empty Helm session from a broken connection', async (t) => {
  const fixture = await setup(t);
  const { env } = await bridgeFor(t, fixture, { batches: [] });
  const lookup = await fixture.run(['images'], { env });
  assert.equal(lookup.code, 0);
  assert.deepEqual(lookup.result, { status: 'completed', supported: true, batches: [] });
  for (const broken of [
    { HELM_ANTIGRAVITY_SOCKET: '' },
    { HELM_ANTIGRAVITY_CAPABILITY: capability },
    { ...env, HELM_ANTIGRAVITY_CAPABILITY: 'wrong-capability' },
  ]) {
    const failure = await fixture.run(['images'], { env: broken });
    assert.equal(failure.code, 1);
    assert.equal(failure.result.status, 'failed');
    assert.match(failure.result.error, /bridge is unavailable/);
    assert.equal(failure.result.supported, undefined);
  }
  await assert.rejects(fixture.record(), { code: 'ENOENT' });
});

test('image handoff requires Helm and never accepts file paths or starts a text-only fallback', async (t) => {
  const fixture = await setup(t);
  const id = conversation + '-1';
  for (const args of [['run'], ['resume', '--conversation-id', conversation]]) {
    const { result } = await fixture.run([...args, '--image', id, '--prompt', 'Inspect']);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /live Helm session/);
  }
  const bridge = await bridgeFor(t, fixture);
  const missing = await fixture.run(['images'], { env: bridge.env });
  assert.equal(missing.code, 1);
  assert.match(missing.result.error, /listing is unavailable/);
  for (const ref of ['example.png', '../image.png', 'data:image/png;base64,AQ==', id]) {
    const { result } = await fixture.run(['run', '--image', ref, '--prompt', 'Inspect'], { env: bridge.env });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /image IDs|requested images/);
  }
  assert.equal(bridge.events.filter(e => e.operation === 'run').length, 1);
  await assert.rejects(fixture.record(), { code: 'ENOENT' });
});
