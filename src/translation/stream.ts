import { bridge } from "../bridge";
import type { TranslationTarget } from "./config";
import { prepare, splitSegments } from "./segments";

const cache = new Map<string, string>();
function remember(key: string, value: string) {
  if (key.length + value.length > 32000) return;
  cache.set(key, value);
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
}

const queue = new Set<() => void>();
let running = 0;

function request(target: TranslationTarget, text: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    function cancel() {
      if (!queue.delete(start)) void bridge.cancelTranslation(requestId).catch(() => {});
      reject(signal.reason);
    }
    function start() {
      if (running >= (target.provider === "custom" ? 1 : 2)) return;
      queue.delete(start);
      running++;
      bridge.translateThinking({ ...target, requestId, text }).then(resolve, reject).finally(() => {
        signal.removeEventListener("abort", cancel);
        running--;
        for (const next of queue) {
          next();
          if (running >= 2) break;
        }
      });
    }
    signal.addEventListener("abort", cancel, { once: true });
    queue.add(start);
    start();
  });
}

export interface TranslationView {
  source: string;
  text: string;
  error?: string;
}

export class TranslationStream {
  private controller = new AbortController();
  private source = "";
  private consumed = 0;
  private parts: string[] = [];
  private pending = 0;
  private done = false;
  private idle?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private readonly prefix: string;

  constructor(private target: TranslationTarget, private publish: (view: TranslationView) => void) {
    this.prefix = JSON.stringify(target);
  }

  cancel() {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    this.controller.abort();
  }

  update(source: string, done: boolean) {
    if (!source.startsWith(this.source)) {
      this.cancel();
      this.controller = new AbortController();
      this.consumed = this.pending = 0;
      this.parts = [];
      this.deadline = undefined;
    }
    this.source = source;
    this.done = done;
    if (this.controller.signal.aborted) return;
    if (done && !this.consumed) {
      const saved = cache.get(this.prefix + "block:" + source);
      if (saved !== undefined) {
        this.publish({ source, text: saved });
        return;
      }
    }
    this.flush(done);
  }

  private flush(force: boolean) {
    clearTimeout(this.idle);
    const rest = this.source.slice(this.consumed);
    const segments = splitSegments(rest, this.target.provider === "custom", force);
    for (const segment of segments) {
      this.consumed += segment.length;
      const index = this.parts.push(segment) - 1;
      const input = segment.trim();
      if (!input) continue;
      const key = this.prefix + "part:" + input;
      const saved = cache.get(key);
      if (saved !== undefined) {
        this.parts[index] = segment.replace(input, () => saved);
        continue;
      }
      const task = prepare(input);
      if (!task) continue;
      const { signal } = this.controller;
      this.pending++;
      request(this.target, task.masked, signal).then(result => {
        if (signal.aborted) return;
        const translated = task.restore(result);
        remember(key, translated);
        this.parts[index] = segment.replace(input, () => translated);
        this.pending--;
        this.emit();
      }).catch(error => {
        if (signal.aborted) return;
        this.cancel();
        this.publish({ source: this.source, text: this.source,
          error: typeof error?.code === "string" && typeof error.message === "string" ? error.message : "翻译失败，请重试" });
      });
    }

    if (segments.length || force) {
      clearTimeout(this.deadline);
      this.deadline = undefined;
    }
    if (!force && this.source.length > this.consumed) {
      const delay = { apple: 300, bing: 500, google: 500, custom: 1000 }[this.target.provider];
      this.idle = setTimeout(() => this.flush(true), delay);
      this.deadline ??= setTimeout(() => this.flush(true), 1500);
    }
    this.emit();
  }

  private emit() {
    const text = this.parts.join("") + this.source.slice(this.consumed);
    if (this.done && !this.pending) remember(this.prefix + "block:" + this.source, text);
    this.publish({ source: this.source, text });
  }
}
