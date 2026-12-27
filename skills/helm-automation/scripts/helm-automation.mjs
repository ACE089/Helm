import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  constants,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const APP_IDENTIFIER = 'local.helm.desktop';
const LOCATIONS = new Set(['global', 'project-local', 'project-shared']);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PARAM_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD/i;
const MAX_STDIN_BYTES = 256 * 1024;

class AutomationError extends Error {}

function usage() {
  return [
    'Usage:',
    '  node helm-automation.mjs list [--project DIR]',
    '  node helm-automation.mjs get --slug SLUG [--location project-local|project-shared|global] [--project DIR]',
    '  node helm-automation.mjs save [--location project-local|project-shared|global] [--project DIR] [--slug SLUG] (--stdin | --file PATH)',
  ].join('\n');
}

function appDataDir(override) {
  if (override) {
    if (!isAbsolute(override)) throw new AutomationError('App data directory must be an absolute path.');
    return override;
  }
  const envOverride = process.env.HELM_AUTOMATIONS_APP_DATA_DIR;
  if (envOverride) {
    if (!isAbsolute(envOverride)) throw new AutomationError('HELM_AUTOMATIONS_APP_DATA_DIR must be absolute.');
    return envOverride;
  }
  const home = homedir();
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', APP_IDENTIFIER);
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), APP_IDENTIFIER);
  }
  return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), APP_IDENTIFIER);
}

function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function projectHash(canonicalProject) {
  return sha256Hex(canonicalProject).slice(0, 16);
}

function automationId(location, canonicalProject, slug) {
  return sha256Hex(`${location}\0${canonicalProject ?? ''}\0${slug}`).slice(0, 24);
}

function resolveCanonicalProject(projectArg) {
  if (!projectArg || typeof projectArg !== 'string' || !projectArg.trim()) {
    throw new AutomationError('Specify --project with an existing project directory.');
  }
  const resolved = resolve(projectArg);
  let canonical;
  try {
    canonical = realpathSync(resolved);
  } catch {
    throw new AutomationError(`Project directory does not exist: ${projectArg}`);
  }
  let st;
  try {
    st = statSync(canonical);
  } catch {
    throw new AutomationError(`Cannot access project directory: ${projectArg}`);
  }
  if (!st.isDirectory()) {
    throw new AutomationError(`Project path is not a directory: ${projectArg}`);
  }
  return canonical;
}

function deriveSlug(name, targetDir) {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  const hash = sha256Hex(name).slice(0, 8);
  const base = ascii.length >= 3 ? ascii : ascii ? `${ascii}-${hash}` : `auto-${hash}`;
  if (!existsSync(join(targetDir, `${base}.json`))) return base;
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${base.slice(0, 58)}-${i}`;
    if (!existsSync(join(targetDir, `${candidate}.json`))) return candidate;
  }
  return `${base.slice(0, 54)}-${randomUUID().slice(0, 8)}`;
}

function hasControlChars(value, allowNewlines = false) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (allowNewlines && (code === 9 || code === 10 || code === 13)) continue;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function validateRelativeCwd(rawCwd) {
  const trimmed = rawCwd.trim();
  if (!trimmed || trimmed === '.') return '.';
  if (isAbsolute(trimmed) || trimmed.startsWith('~')) {
    throw new AutomationError('Project automation cwd must be relative to the project root.');
  }
  if (hasControlChars(trimmed)) {
    throw new AutomationError('cwd contains invalid control characters.');
  }
  const segments = trimmed.split(/[\\/]+/);
  let depth = 0;
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      depth -= 1;
      if (depth < 0) throw new AutomationError('cwd cannot escape outside the project root.');
    } else {
      depth += 1;
    }
  }
  const normalized = normalize(trimmed).replace(/\\/g, '/');
  if (normalized === '..' || normalized.startsWith('../') || isAbsolute(normalized)) {
    throw new AutomationError('cwd cannot escape outside the project root.');
  }
  return normalized || '.';
}

function validateGlobalCwd(rawCwd) {
  const trimmed = rawCwd.trim();
  if (!trimmed || trimmed === '.') return '.';
  if (hasControlChars(trimmed)) {
    throw new AutomationError('cwd contains invalid control characters.');
  }
  if (trimmed === '~' || trimmed.startsWith('~/')) return trimmed;
  if (isAbsolute(trimmed)) return normalize(trimmed);
  return validateRelativeCwd(trimmed);
}

function validateDefinition(raw, location) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AutomationError('Automation definition must be a JSON object.');
  }
  if (raw.schema !== undefined && raw.schema !== 1) {
    throw new AutomationError('Unsupported schema version; expected schema: 1.');
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 120 || hasControlChars(name)) {
    throw new AutomationError('name must be a non-empty string up to 120 characters without control characters.');
  }
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  if (description.length > 1000 || hasControlChars(description, true)) {
    throw new AutomationError('description must be at most 1000 characters.');
  }
  const command = typeof raw.command === 'string' ? raw.command : '';
  if (!command.trim() || Buffer.byteLength(command, 'utf8') > 65536 || command.includes('\0')) {
    throw new AutomationError('command must be a non-empty shell command up to 64 KB.');
  }
  const rawCwd = typeof raw.cwd === 'string' ? raw.cwd : '.';
  const cwd = location === 'global' ? validateGlobalCwd(rawCwd) : validateRelativeCwd(rawCwd);

  const params = [];
  const seenKeys = new Set();
  if (raw.params !== undefined) {
    if (!Array.isArray(raw.params) || raw.params.length > 32) {
      throw new AutomationError('params must be an array of at most 32 items.');
    }
    for (const item of raw.params) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new AutomationError('Each param must be an object.');
      }
      const key = typeof item.key === 'string' ? item.key.trim() : '';
      if (!PARAM_KEY_RE.test(key)) {
        throw new AutomationError(`Invalid param key "${key}": use uppercase letters, digits, and underscores (^[A-Z][A-Z0-9_]{0,63}$).`);
      }
      if (seenKeys.has(key)) {
        throw new AutomationError(`Duplicate param key "${key}".`);
      }
      seenKeys.add(key);
      const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : key;
      if (label.length > 80 || hasControlChars(label)) {
        throw new AutomationError(`Invalid label for param "${key}".`);
      }
      const type = item.type;
      if (type !== 'text' && type !== 'select' && type !== 'boolean') {
        throw new AutomationError(`Invalid type for param "${key}": choose text, select, or boolean.`);
      }
      const param = { key, label, type };
      if (type === 'select') {
        if (!Array.isArray(item.options) || item.options.length === 0 || item.options.length > 64) {
          throw new AutomationError(`Select param "${key}" requires 1..64 options.`);
        }
        const opts = item.options.map((o) => {
          if (typeof o !== 'string' || !o.trim() || hasControlChars(o)) {
            throw new AutomationError(`Select param "${key}" has an invalid option.`);
          }
          return o.trim();
        });
        param.options = [...new Set(opts)];
        if (item.default !== undefined && item.default !== '') {
          if (typeof item.default !== 'string' || !param.options.includes(item.default)) {
            throw new AutomationError(`Default value for select param "${key}" must be one of its options.`);
          }
          param.default = item.default;
        }
      } else if (type === 'boolean') {
        if (item.default !== undefined) {
          if (typeof item.default !== 'boolean') {
            throw new AutomationError(`Default value for boolean param "${key}" must be true or false.`);
          }
          param.default = item.default;
        }
      } else if (item.default !== undefined) {
        if (typeof item.default !== 'string' || item.default.includes('\0')) {
          throw new AutomationError(`Default value for text param "${key}" must be a string.`);
        }
        param.default = item.default;
      }
      if (item.required === true && type !== 'boolean') {
        param.required = true;
      }
      params.push(param);
    }
  }

  const env = {};
  if (raw.env !== undefined) {
    if (!raw.env || typeof raw.env !== 'object' || Array.isArray(raw.env)) {
      throw new AutomationError('env must be a key-value object.');
    }
    const entries = Object.entries(raw.env);
    if (entries.length > 64) {
      throw new AutomationError('env supports at most 64 entries.');
    }
    for (const [k, v] of entries) {
      if (!ENV_KEY_RE.test(k)) {
        throw new AutomationError(`Invalid env key "${k}".`);
      }
      if (k.toUpperCase().startsWith('HELM_PARAM_')) {
        throw new AutomationError(`env key "${k}" cannot use reserved HELM_PARAM_ prefix.`);
      }
      if (SECRET_KEY_RE.test(k)) {
        throw new AutomationError(
          `env key "${k}" appears to hold a secret (matched KEY/TOKEN/SECRET/PASSWORD); keep secrets in your local shell environment instead.`,
        );
      }
      if (typeof v !== 'string' || v.includes('\0')) {
        throw new AutomationError(`env value for "${k}" must be a string.`);
      }
      env[k] = v;
    }
  }

  const confirm = Boolean(raw.confirm);
  let timeoutMinutes = 60;
  if (raw.timeoutMinutes !== undefined && raw.timeoutMinutes !== null) {
    if (!Number.isInteger(raw.timeoutMinutes) || raw.timeoutMinutes < 1 || raw.timeoutMinutes > 1440) {
      throw new AutomationError('timeoutMinutes must be an integer between 1 and 1440.');
    }
    timeoutMinutes = raw.timeoutMinutes;
  }

  const artifacts = [];
  if (raw.artifacts !== undefined) {
    if (!Array.isArray(raw.artifacts) || raw.artifacts.length > 32) {
      throw new AutomationError('artifacts must be an array of at most 32 paths.');
    }
    for (const art of raw.artifacts) {
      if (typeof art !== 'string' || !art.trim() || hasControlChars(art)) {
        throw new AutomationError('Each artifact path must be a non-empty string.');
      }
      const trimmedArt = art.trim();
      if (location === 'project-shared' && (isAbsolute(trimmedArt) || trimmedArt.startsWith('~'))) {
        throw new AutomationError('project-shared artifacts must use project-relative paths without machine-local paths.');
      }
      artifacts.push(trimmedArt);
    }
  }

  const out = {
    schema: 1,
    name,
    description,
    command,
    cwd,
    params,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    confirm,
    timeoutMinutes,
    artifacts,
    origin: 'agent',
  };
  return out;
}

function writeAtomic(filePath, content, mode) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);
  let fd;
  try {
    fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_STDIN_BYTES) throw new AutomationError('Input JSON exceeds 256 KB limit.');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) throw new AutomationError('No JSON provided on stdin.');
  return text;
}

function targetDirFor(appData, location, canonicalProject) {
  if (location === 'global') {
    return join(appData, 'automations', 'global');
  }
  if (location === 'project-local') {
    return join(appData, 'automations', 'projects', projectHash(canonicalProject));
  }
  if (location === 'project-shared') {
    return join(canonicalProject, '.helm', 'automations');
  }
  throw new AutomationError(`Invalid location "${location}".`);
}

function readJsonDir(dir, location, canonicalProject) {
  if (!existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const slug = entry.name.slice(0, -5);
    if (!SLUG_RE.test(slug)) continue;
    const file = join(dir, entry.name);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const proj = location === 'global' ? undefined : canonicalProject || (typeof parsed.project === 'string' ? parsed.project : undefined);
      items.push({
        id: automationId(location, proj, slug),
        slug,
        name: typeof parsed.name === 'string' ? parsed.name : slug,
        description: typeof parsed.description === 'string' ? parsed.description : '',
        location,
        ...(proj ? { projectPath: proj } : {}),
        cwd: typeof parsed.cwd === 'string' ? parsed.cwd : '.',
        origin: parsed.origin === 'agent' ? 'agent' : 'user',
        file,
      });
    } catch (err) {
      const proj = location === 'global' ? undefined : canonicalProject;
      items.push({
        id: automationId(location, proj, slug),
        slug,
        name: slug,
        location,
        ...(proj ? { projectPath: proj } : {}),
        file,
        error: err instanceof Error ? err.message : 'Invalid JSON',
      });
    }
  }
  items.sort((a, b) => a.slug.localeCompare(b.slug));
  return items;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help' || command === '-h') {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (!['list', 'get', 'save'].includes(command)) {
    throw new AutomationError(`Unknown command "${command}". Only list, get, and save are supported.\n${usage()}`);
  }

  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        location: { type: 'string' },
        project: { type: 'string' },
        slug: { type: 'string' },
        file: { type: 'string' },
        stdin: { type: 'boolean' },
        'app-data-dir': { type: 'string' },
      },
      strict: true,
    }));
  } catch (err) {
    throw new AutomationError(`${err instanceof Error ? err.message : 'Invalid arguments'}\n${usage()}`);
  }

  const appData = appDataDir(values['app-data-dir']);

  if (command === 'list') {
    const results = [...readJsonDir(targetDirFor(appData, 'global'), 'global')];
    if (values.project) {
      const canonicalProject = resolveCanonicalProject(values.project);
      results.push(
        ...readJsonDir(targetDirFor(appData, 'project-local', canonicalProject), 'project-local', canonicalProject),
        ...readJsonDir(targetDirFor(appData, 'project-shared', canonicalProject), 'project-shared', canonicalProject),
      );
    }
    process.stdout.write(`${JSON.stringify({ automations: results }, null, 2)}\n`);
    return;
  }

  const location = values.location ?? 'project-local';
  if (!LOCATIONS.has(location)) {
    throw new AutomationError(`Invalid --location "${location}". Expected project-local, project-shared, or global.`);
  }
  const canonicalProject = location === 'global' ? undefined : resolveCanonicalProject(values.project);

  if (command === 'get') {
    const slug = values.slug?.trim() ?? '';
    if (!SLUG_RE.test(slug)) {
      throw new AutomationError('Provide a valid --slug matching ^[a-z0-9][a-z0-9_-]{0,63}$.');
    }
    const file = join(targetDirFor(appData, location, canonicalProject), `${slug}.json`);
    if (!existsSync(file)) {
      throw new AutomationError(`Automation "${slug}" not found in ${location}.`);
    }
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    process.stdout.write(`${JSON.stringify({
      id: automationId(location, canonicalProject, slug),
      slug,
      location,
      ...(canonicalProject ? { projectPath: canonicalProject } : {}),
      file,
      definition: parsed,
    }, null, 2)}\n`);
    return;
  }

  if (Boolean(values.stdin) === Boolean(values.file)) {
    throw new AutomationError('Supply exactly one of --stdin or --file.');
  }
  const rawText = values.stdin ? await readStdin() : readFileSync(resolve(values.file), 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new AutomationError(`Invalid JSON payload: ${err instanceof Error ? err.message : String(err)}`);
  }

  const validated = validateDefinition(parsed, location);
  const dir = targetDirFor(appData, location, canonicalProject);
  let slug = values.slug?.trim() || (typeof parsed.slug === 'string' ? parsed.slug.trim() : '');
  if (slug) {
    if (!SLUG_RE.test(slug)) {
      throw new AutomationError(`Invalid slug "${slug}": use lowercase letters, digits, hyphens, or underscores (^[a-z0-9][a-z0-9_-]{0,63}$).`);
    }
  } else {
    slug = deriveSlug(validated.name, dir);
  }

  if (location === 'project-local' && canonicalProject) {
    const rel = relative(canonicalProject, resolve(canonicalProject, validated.cwd));
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new AutomationError('cwd cannot escape outside the project root.');
    }
    validated.project = canonicalProject;
  } else if (location === 'project-shared' && canonicalProject) {
    const rel = relative(canonicalProject, resolve(canonicalProject, validated.cwd));
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new AutomationError('cwd cannot escape outside the project root.');
    }
  }

  const file = join(dir, `${slug}.json`);
  const existed = existsSync(file);
  const fileMode = location === 'project-shared' ? 0o644 : 0o600;
  writeAtomic(file, `${JSON.stringify(validated, null, 2)}\n`, fileMode);
  if (location === 'project-local' && canonicalProject) {
    writeAtomic(join(dir, '.project'), canonicalProject, 0o600);
  }

  const result = {
    helmAutomation: true,
    action: existed ? 'updated' : 'created',
    id: automationId(location, canonicalProject, slug),
    slug,
    name: validated.name,
    location,
    ...(canonicalProject ? { projectPath: canonicalProject } : {}),
    file,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((err) => {
  const message = err instanceof AutomationError ? err.message : (err instanceof Error ? err.message : String(err));
  process.stderr.write(`helm-automation error: ${message}\n`);
  process.exitCode = 1;
});
