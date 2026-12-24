import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';

const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
const modelId = /^[a-z0-9][a-z0-9._/:\-]{0,119}$/i;
const runId = /^[a-z0-9_-]{1,64}$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxPrompt = 128 * 1024;
const maxStreamLine = 1024 * 1024;
const maxPublicText = 2048;
const childEnvironmentKeys = [
  'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES',
  'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'SystemRoot',
  'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'XDG_STATE_HOME',
];

class RunnerError extends Error {}

function usage() {
  return [
    'node agy-runner.mjs models',
    'node agy-runner.mjs images (checks Helm support and lists available images)',
    'node agy-runner.mjs run [--run-id ID] [--name NAME] [--model ID] [--effort LEVEL] [--image ID ...] (--prompt TEXT | --prompt-stdin)',
    'node agy-runner.mjs resume --conversation-id UUID [--run-id ID] [--name NAME] [--model ID] [--effort LEVEL] [--image ID ...] (--prompt TEXT | --prompt-stdin)',
    `Effort levels: ${levels.join(', ')}, highest.`,
  ].join('\n');
}

function parseInvocation(args) {
  const [operation, ...flags] = args;
  if (flags.length === 0 && ['models', 'images', '--help', 'help'].includes(operation)) return { operation };
  if (operation !== 'run' && operation !== 'resume') throw new RunnerError('Choose run, resume, images, or models. See --help.');
  let values;
  try {
    ({ values } = parseArgs({ args: flags, options: {
      'run-id': { type: 'string' }, name: { type: 'string' }, model: { type: 'string' },
      effort: { type: 'string' }, 'conversation-id': { type: 'string' },
      image: { type: 'string', multiple: true },
      prompt: { type: 'string' }, 'prompt-stdin': { type: 'boolean' },
    } }));
  } catch {
    throw new RunnerError('Invalid runner arguments. See --help.');
  }
  const { name = 'Antigravity', model, effort, prompt, 'prompt-stdin': stdin } = values;
  const id = values['run-id'] ?? randomUUID();
  const resumeId = values['conversation-id'];
  if (!runId.test(id)) throw new RunnerError('Invalid run ID.');
  if (!name.trim() || Buffer.byteLength(name) > 120 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new RunnerError('Invalid run name.');
  if (model !== undefined && !modelId.test(model)) throw new RunnerError('Invalid model ID.');
  if (effort !== undefined && ![...levels, 'highest'].includes(effort)) throw new RunnerError('Invalid effort level.');
  if (operation === 'resume' && !uuid.test(resumeId ?? '')) throw new RunnerError('Resume requires a full conversation UUID.');
  if (operation === 'run' && resumeId !== undefined) throw new RunnerError('Use resume to load a conversation ID.');
  if (Boolean(stdin) === (prompt !== undefined)) throw new RunnerError('Supply exactly one of --prompt and --prompt-stdin.');
  const imageIds = values.image;
  if (imageIds && (imageIds.length > 128 || new Set(imageIds).size !== imageIds.length ||
      imageIds.some((id) => !uuid.test(id.slice(0, 36)) || !/^-[1-9][0-9]{0,2}$/.test(id.slice(36))))) {
    throw new RunnerError('Use unique image IDs from the Helm images command.');
  }
  return { operation, imageIds, runId: id, name: name.trim(), model, effort, prompt, stdin, resumeId: resumeId?.toLowerCase() };
}

async function readPrompt(invocation, signal) {
  let prompt = invocation.prompt;
  if (invocation.stdin) {
    const chunks = [];
    let bytes = 0;
    const stop = () => process.stdin.destroy();
    signal.addEventListener('abort', stop, { once: true });
    try {
      for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > maxPrompt) throw new RunnerError('The task prompt is too long.');
        chunks.push(chunk);
      }
      prompt = Buffer.concat(chunks).toString('utf8');
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  if (!prompt?.trim() || prompt.includes('\0')) throw new RunnerError('Provide a nonempty task prompt.');
  if (Buffer.byteLength(prompt) > maxPrompt) throw new RunnerError('The task prompt is too long.');
  return prompt;
}

function checkSessionStorage(home) {
  if (!process.env.CODEX_SANDBOX) return;
  // A first run may need to create the directory. Probe the nearest
  // existing parent without writing anything to the user's home.
  const parts = ['.gemini', 'antigravity-cli', 'conversations'];
  for (let depth = parts.length; depth >= 0; depth--) {
    try {
      accessSync(join(home, ...parts.slice(0, depth)), constants.W_OK | constants.X_OK);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') break;
    }
  }
  throw new RunnerError('Cannot access writable Antigravity session storage. Stopped before launch. Request host approval once if permitted.');
}

function cleanEnvironment(ready) {
  const home = ready ? ready.home : homedir();
  const inheritedPath = ready ? ready.path : process.env.PATH;
  const paths = (inheritedPath ?? '').split(delimiter).filter(isAbsolute);
  if (process.platform !== 'win32') {
    paths.push(join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin');
  }
  const env = { HOME: home, PATH: [...new Set(paths)].join(delimiter) };
  const source = ready ? ready.env : process.env;
  for (const key of childEnvironmentKeys) {
    const value = source?.[key];
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

async function openBridge(hello, controller) {
  const path = process.env.HELM_ANTIGRAVITY_SOCKET;
  const token = process.env.HELM_ANTIGRAVITY_CAPABILITY;
  if (path === undefined && token === undefined) {
    if (hello.imageIds) throw new RunnerError('Image references require a live Helm session.');
    return undefined;
  }
  if (!path || !token) throw new RunnerError('The Helm Antigravity bridge is unavailable.');
  controller.signal.throwIfAborted();
  const socket = createConnection(path);
  let ready;
  let closing = false;
  const stop = () => {
    if (!ready) socket.destroy();
  };
  controller.signal.addEventListener('abort', stop, { once: true });
  try {
    ready = await new Promise((resolve, reject) => {
      let response = '';
      const unavailable = () => new RunnerError(hello.imageIds
        ? 'Helm could not prepare the requested images. Check the live session and image IDs.'
        : 'The Helm Antigravity bridge is unavailable.');
      const timeout = setTimeout(() => socket.destroy(), 3000);
      socket.on('error', () => reject(unavailable()));
      socket.on('close', () => {
        clearTimeout(timeout);
        reject(unavailable());
        if (ready && hello.operation === 'run' && !closing) controller.abort();
      });
      socket.once('connect', () => socket.write(`${JSON.stringify({ type: 'hello', token, pid: process.pid, ...hello })}\n`));
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        if (ready) return;
        response += chunk;
        if (Buffer.byteLength(response) > 32768) return socket.destroy();
        const newline = response.indexOf('\n');
        if (newline === -1) return;
        let data;
        try { data = JSON.parse(response.slice(0, newline)); } catch { return socket.destroy(); }
        if (data?.type !== 'ready' || typeof data.bypass !== 'boolean' ||
            typeof data.home !== 'string' || !isAbsolute(data.home) || typeof data.path !== 'string') return socket.destroy();
        clearTimeout(timeout);
        resolve(data);
      });
    });
    return {
      ready,
      send(message) {
        if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
      },
      close(message) {
        closing = true;
        if (!socket.destroyed) socket.end(message && `${JSON.stringify(message)}\n`, () => socket.destroy());
      },
    };
  } finally {
    controller.signal.removeEventListener('abort', stop);
  }
}

function execute(args, env, signal, onStdout, input) {
  signal.throwIfAborted();
  const useProcessGroup = process.platform !== 'win32';
  return new Promise((resolve) => {
    const child = spawn('agy', args, {
      env, detached: useProcessGroup, windowsHide: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let spawnError;
    let killTimer;
    const kill = (kind) => {
      if (!child.pid) return;
      try {
        if (useProcessGroup) process.kill(-child.pid, kind);
        else child.kill(kind);
      } catch { /* The process group already exited. */ }
    };
    const stop = () => {
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 1200);
    };
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', (error) => { spawnError = error.code; });
    child.stdout.on('data', onStdout);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
    child.on('close', (code, exitSignal) => {
      if (killTimer) clearTimeout(killTimer);
      if (signal.aborted) kill('SIGKILL');
      signal.removeEventListener('abort', stop);
      resolve({ code, exitSignal, spawnError, stderr });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function safeFailure(error, fallback) {
  if (/authenticat(?:ion|ed) required|not logged in|sign in|login required|unauthenticated/i.test(error)) {
    return 'Antigravity needs an active CLI sign-in.';
  }
  if (/invalid model selection|not recognized as a known model|no .*effort|effort is not supported/i.test(error)) {
    return 'This model or effort is unavailable. Check the runner’s models command.';
  }
  if (/conversation (?:was )?not found|no conversation|unable to load conversation/i.test(error)) {
    return 'Antigravity could not resume that conversation.';
  }
  if (/permission denied|permission required|permission was denied/i.test(error)) {
    return 'Antigravity reported a permission denial.';
  }
  if (/quota|rate limit|resource_exhausted/i.test(error)) return 'Antigravity reported a quota or rate limit.';
  return fallback;
}

function splitModel(id) {
  const match = /^(.*)-(none|low|medium|high|xhigh|max)$/i.exec(id);
  return match ? { family: match[1], effort: match[2].toLowerCase() } : { family: id };
}

async function discoverModels(controller) {
  const bridge = await openBridge({ operation: 'models' }, controller);
  try {
    const chunks = [];
    let bytes = 0;
    const deadline = AbortSignal.timeout(30000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const result = await execute(['models'], cleanEnvironment(bridge?.ready), signal, (chunk) => {
      bytes += chunk.length;
      if (bytes <= maxStreamLine) chunks.push(chunk);
    });
    controller.signal.throwIfAborted();
    if (deadline.aborted) throw new RunnerError('Antigravity timed out while listing models.');
    if (result.spawnError === 'ENOENT') throw new RunnerError('Antigravity CLI (agy) was not found.');
    if (result.code !== 0) throw new RunnerError(safeFailure(result.stderr, 'Antigravity could not list models.'));
    if (bytes > maxStreamLine) throw new RunnerError('The Antigravity model list is too large.');
    const ids = new Set();
    for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
      const [id, name] = line.split('\r').at(-1).trim().split(/\s+/, 2);
      if (name && modelId.test(id) && !/^(?:available|error|loading|warning)$/i.test(id)) ids.add(id);
    }
    if (ids.size === 0) throw new RunnerError('Antigravity did not return any model IDs.');
    return [...ids];
  } finally {
    bridge?.close();
  }
}

async function resolveModel(invocation, controller) {
  let { model, effort } = invocation;
  if (!model && invocation.operation === 'resume') {
    if (effort) throw new RunnerError('Supply --model when changing effort on a resumed conversation.');
    return {};
  }
  model ??= 'gemini-helium';
  if (/orchestrator/i.test(model)) return { model };
  const { family, effort: pinned } = splitModel(model);
  if (!effort && !pinned && !/^gemini-/i.test(family)) return { model };
  effort ??= pinned ?? 'high';
  if (effort === 'highest') {
    const available = await discoverModels(controller);
    for (const level of ['max', 'xhigh', 'high']) {
      const variant = available.find((id) => {
        const candidate = splitModel(id);
        return candidate.family.toLowerCase() === family.toLowerCase() && candidate.effort === level;
      });
      if (variant) return { model: variant, effort: level };
    }
    throw new RunnerError('No high, xhigh, or max variant was listed for this model.');
  }
  if (pinned === effort) return { model, effort };
  if (family === 'gemini-helium' && effort !== 'max') return { model: `${family}-${effort}`, effort };
  return { model: family, effort, effortFlag: effort };
}

function readLines(onLine) {
  let chunks = [];
  let bytes = 0;
  function flush() {
    if (bytes > 0 && bytes <= maxStreamLine) onLine(Buffer.concat(chunks).toString('utf8'));
    chunks = [];
    bytes = 0;
  }
  return {
    write(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        bytes += end - start;
        if (bytes <= maxStreamLine) chunks.push(chunk.subarray(start, end));
        if (newline < 0) break;
        flush();
        start = newline + 1;
      }
    },
    flush,
  };
}

function limitUtf8(text, max) {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  let end = max - Buffer.byteLength('…');
  while ((bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}…`;
}

const redactions = Object.entries(process.env)
  .filter(([key, value]) => /(?:token|secret|password|proxy|api.?key|authorization|capability)/i.test(key) && value.length >= 8)
  .map(([, value]) => value).sort((a, b) => b.length - a.length);

function publicText(value, prompt, maxBytes = maxPublicText) {
  if (typeof value !== 'string') return undefined;
  let text = value.slice(0, 32768);
  if (prompt?.length >= 8) text = text.replaceAll(prompt, '[task prompt]');
  for (const secret of redactions) text = text.replaceAll(secret, '[redacted]');
  text = text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/(\b(?:bearer|authorization:\s*basic)\s+)[\w.+/=-]+/gi, '$1[redacted]')
    .replace(/((?<![\w-])["']?[\w-]{0,48}(?:api[_-]?key|token|secret|password|passwd)[\w-]{0,48}["']?\s*[:=]\s*)(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s,;`]+)/gi, '$1[redacted]')
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|AIza[\w-]{20,}|gh[pousr]_[a-z0-9]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/gi, '[redacted]')
    .replace(/(?:https?|socks5h?):\/\/[^\s/@]+:[^\s/@]+@[^\s]+/gi, '[redacted]')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|[\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  return text ? limitUtf8(text, maxBytes) : undefined;
}

// stream-json supports text input only. Require a successful multimodal read
// for each selected file before reporting an image-dependent task as complete.
function readPath(parameters) {
  if (typeof parameters === 'string') {
    try { parameters = JSON.parse(parameters); } catch { return undefined; }
  }
  if (!parameters || typeof parameters !== 'object') return undefined;
  return Object.entries(parameters).find(([key]) => /^(?:absolute_?path|file_?path|path|target_?file)$/i.test(key))?.[1];
}

async function runAgent(invocation, prompt, selection, bridge, signal, state) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (invocation.resumeId) args.push('--conversation', invocation.resumeId);
  if (selection.model) args.push('--model', selection.model);
  if (selection.effortFlag) args.push('--effort', selection.effortFlag);
  if (bridge?.ready.bypass) args.push('--dangerously-skip-permissions');

  let content = prompt;
  const unread = new Set();
  const pendingReads = new Map();
  if (invocation.imageIds) {
    const paths = bridge?.ready.imagePaths;
    if (!Array.isArray(paths) || paths.length !== invocation.imageIds.length || new Set(paths).size !== paths.length ||
        paths.some((path) => typeof path !== 'string' || !isAbsolute(path) || dirname(path) !== dirname(paths[0]))) {
      throw new RunnerError('Helm did not provide all requested images.');
    }
    const directory = dirname(paths[0]);
    args.push('--add-dir', directory);
    redactions.push(directory);
    for (const path of paths) unread.add(path);
    content += '\n\nOriginal images from the user, in order. Before working, call read_file on each absolute path below to inspect the image. If any cannot be viewed, stop and report it. Do not copy the files or repeat their temporary paths.\n' + paths.join('\n');
  }

  let result;
  let mismatchedConversation = false;
  const responseSteps = new Map();
  let progressCount = 0;
  const report = (progress) => {
    if (progressCount < 160) {
      bridge?.send({ type: 'progress', ...progress });
      progressCount += 1;
    }
  };
  const identify = (id) => {
    if (typeof id !== 'string' || !uuid.test(id)) return false;
    id = id.toLowerCase();
    const expected = state.conversationId ?? invocation.resumeId;
    if (expected && expected !== id) {
      mismatchedConversation = true;
      return false;
    }
    if (!state.conversationId) {
      state.conversationId = id;
      // Only send the task once, to a host that explicitly supports it. Keep
      // space for JSON escaping inside the bridge's 8 KiB frame limit.
      const started = { type: 'started', conversationId: id };
      if (bridge?.ready.supportsTaskMessage === true) {
        started.taskMessage = publicText(prompt, undefined, 6144);
        if (Buffer.byteLength(JSON.stringify(started)) >= 8192) {
          started.taskMessage = limitUtf8(started.taskMessage, 3900);
        }
      }
      bridge?.send(started);
    }
    return true;
  };
  const stream = readLines((line) => {
    if (mismatchedConversation || result || signal.aborted) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.event === 'init') {
      identify(event.conversation_id);
      return;
    }
    if (event?.event === 'result' && event.result && typeof event.result.status === 'string') {
      identify(event.result.conversation_id);
      result = event.result;
      return;
    }
    const step = event?.event === 'step_update' && event.step_update;
    if (!bridge || !step || !identify(step.conversation_id)) return;
    const stepIndex = step.step_index;
    if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 10000) return;
    if (step.step_type === 'tool' && ['ACTIVE', 'DONE'].includes(step.state)) {
      const rawName = step.tool_name ?? step.tool_info?.name;
      if (unread.size && rawName === 'read_file') {
        const path = readPath(step.tool_info?.parameters) ?? pendingReads.get(stepIndex);
        if (step.state === 'ACTIVE' && unread.has(path)) pendingReads.set(stepIndex, path);
        if (step.state === 'DONE') {
          pendingReads.delete(stepIndex);
          if (!step.tool_info?.error) unread.delete(path);
        }
      }
      const safeName = typeof rawName === 'string' && /^[a-z0-9_.:-]{1,120}$/i.test(rawName) ? publicText(rawName) : undefined;
      const toolName = safeName && limitUtf8(safeName, 120);
      const status = step.state === 'ACTIVE' ? 'running' : step.tool_info?.error ? 'failed' : 'completed';
      report({ activity: 'tool', stepIndex, toolName, status });
    } else if (step.step_type === 'agent_response' && ['ACTIVE', 'DONE'].includes(step.state)) {
      const delta = typeof step.text_delta === 'string' ? step.text_delta : '';
      const text = ((responseSteps.get(stepIndex) ?? '') + delta).slice(0, 16384);
      if (step.state === 'DONE') {
        responseSteps.delete(stepIndex);
        report({ activity: 'working', stepIndex, status: 'completed', text: publicText(text, prompt) });
      } else if (responseSteps.size < 32 || responseSteps.has(stepIndex)) {
        responseSteps.set(stepIndex, text);
      }
    }
  });
  const input = `${JSON.stringify({ event: 'user', message: { content } })}\n`;
  const exit = await execute(args, cleanEnvironment(bridge?.ready), signal, stream.write, input);
  stream.flush();
  signal.throwIfAborted();
  if (mismatchedConversation) throw new RunnerError('Antigravity returned an unexpected conversation ID.');
  if (exit.spawnError === 'ENOENT') throw new RunnerError('Antigravity CLI (agy) was not found.');
  if (['CANCELED', 'INTERRUPTED'].includes(result?.status) || exit.exitSignal) {
    return { status: 'interrupted', error: 'Antigravity was interrupted.' };
  }
  if (exit.code !== 0 || result?.status !== 'SUCCESS' || !state.conversationId) {
    const error = typeof result?.error === 'string' ? result.error : '';
    throw new RunnerError(safeFailure(`${error}\n${exit.stderr}`, 'Antigravity ended without a successful result.'));
  }
  if (unread.size) throw new RunnerError('Antigravity did not confirm reading every requested image. Verify the files and model support.');
  return { status: 'completed', summary: publicText(result.response, prompt) };
}

async function main() {
  const controller = new AbortController();
  const state = {};
  let bridge;
  let outcome;
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  try {
    const invocation = parseInvocation(process.argv.slice(2));
    if (['--help', 'help'].includes(invocation.operation)) {
      process.stdout.write(`${usage()}\n`);
      return;
    }
    if (invocation.operation === 'images') {
      const listing = await openBridge({ operation: 'images' }, controller);
      listing?.close();
      const batches = listing ? listing.ready.batches : [];
      if (!Array.isArray(batches)) throw new RunnerError('Helm image listing is unavailable.');
      outcome = { status: 'completed', supported: Boolean(listing), batches };
    } else if (invocation.operation === 'models') {
      const ids = await discoverModels(controller);
      outcome = { status: 'completed', models: ids.map((id) => ({ id, ...splitModel(id) })) };
    } else {
      const prompt = await readPrompt(invocation, controller.signal);
      const home = homedir();
      checkSessionStorage(home);
      const selection = await resolveModel(invocation, controller);
      bridge = await openBridge({
        operation: 'run', runId: invocation.runId, name: limitUtf8(publicText(invocation.name, prompt) ?? 'Antigravity', 120),
        model: selection.model, effort: selection.effort, resumeId: invocation.resumeId, imageIds: invocation.imageIds,
      }, controller);
      if (bridge && bridge.ready.home !== home) checkSessionStorage(bridge.ready.home);
      outcome = await runAgent(invocation, prompt, selection, bridge, controller.signal, state);
    }
  } catch (error) {
    outcome = controller.signal.aborted
      ? { status: 'interrupted', error: 'Antigravity was interrupted.' }
      : { status: 'failed', error: error instanceof RunnerError ? error.message : 'The Antigravity runner failed.' };
  } finally {
    bridge?.close({ type: 'finished', status: outcome.status, conversationId: state.conversationId, summary: outcome.summary ?? outcome.error });
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
  }
  if (outcome.status !== 'completed') process.exitCode = outcome.status === 'interrupted' ? 130 : 1;
  process.stdout.write(`${JSON.stringify({ ...outcome, conversationId: state.conversationId })}\n`);
}

await main();
