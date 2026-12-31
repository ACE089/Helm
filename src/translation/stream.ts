import { bridge } from "../bridge";
import { localizeBackendMessage } from "../bridge/localize";
import { msg } from "../locale";
import type { TranslationService, TranslationTarget } from "./config";
import { joinSegments, prepare, splitSegments } from "./segments";

const CACHE_LIMIT = 1024;
const APPLE_PROBE_INTERVAL_MS = 3000;

const cache = new Map<string, string>();
function readCache(key: string): string | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function remember(key: string, value: string) {
  if (key.length + value.length > 32000) return;
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

export function targetCacheKey(target: TranslationTarget): string {
  return JSON.stringify(target);
}

export function peekCachedTranslation(target: TranslationTarget, source: string): string | undefined {
  if (!source) return undefined;
  return readCache(targetCacheKey(target) + "block:" + source);
}

export function peekCachedPart(target: TranslationTarget, input: string): string | undefined {
  if (!input) return undefined;
  return readCache(targetCacheKey(target) + "part:" + input);
}

export function rememberCachedPart(target: TranslationTarget, input: string, translated: string) {
  if (!input) return;
  remember(targetCacheKey(target) + "part:" + input, translated);
}

interface ScheduleState {
  priority: number;
  suspended: boolean;
}

const DEFAULT_SCHEDULE: ScheduleState = { priority: 0, suspended: false };

interface FlightWaiter {
  resolve: (value: string) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
  schedule: ScheduleState;
  order: number;
}

interface SharedFlight {
  key: string;
  requestId: string;
  task: QueuedTask;
  started: boolean;
  settled: boolean;
  waiters: Set<FlightWaiter>;
}

interface QueuedTask {
  provider: TranslationService;
  schedule: () => { eligible: boolean; priority: number; order: number };
  start: () => void;
}

let nextOrder = 0;
const queue = new Set<QueuedTask>();
const inFlight = new Map<string, SharedFlight>();
const runningByProvider: Record<TranslationService, number> = {
  apple: 0,
  bing: 0,
  google: 0,
  custom: 0,
};

function concurrencyLimit(provider: TranslationService): number {
  switch (provider) {
    case "custom":
      return 1;
    case "bing":
      return 3;
    case "google":
    case "apple":
      return 2;
  }
}

function drainQueue(provider?: TranslationService) {
  while (true) {
    let best: QueuedTask | undefined;
    let bestPriority = -Infinity;
    let bestOrder = Infinity;
    for (const item of queue) {
      if (provider && item.provider !== provider) continue;
      if (runningByProvider[item.provider] >= concurrencyLimit(item.provider)) continue;
      const sched = item.schedule();
      if (!sched.eligible) continue;
      if (
        sched.priority > bestPriority ||
        (sched.priority === bestPriority && sched.order < bestOrder)
      ) {
        best = item;
        bestPriority = sched.priority;
        bestOrder = sched.order;
      }
    }
    if (!best) break;
    best.start();
  }
}

interface AppleDownloadWatcher {
  target: TranslationTarget;
  sample: string;
  listeners: Set<() => void>;
  timer?: ReturnType<typeof setInterval>;
  probing: boolean;
  onFocus?: () => void;
}

const appleDownloadWatchers = new Map<string, AppleDownloadWatcher>();

function appleWatcherKey(target: TranslationTarget): string {
  return target.targetLanguage;
}

function stopAppleWatcher(key: string) {
  const watcher = appleDownloadWatchers.get(key);
  if (!watcher) return;
  if (watcher.timer !== undefined) clearInterval(watcher.timer);
  if (watcher.onFocus && typeof window !== "undefined") {
    window.removeEventListener("focus", watcher.onFocus);
  }
  appleDownloadWatchers.delete(key);
}

function notifyAppleDownloadReady(target: TranslationTarget) {
  if (target.provider !== "apple") return;
  const key = appleWatcherKey(target);
  const current = appleDownloadWatchers.get(key);
  if (!current) return;
  const listeners = [...current.listeners];
  stopAppleWatcher(key);
  for (const resume of listeners) resume();
}

function probeAppleDownload(key: string) {
  const watcher = appleDownloadWatchers.get(key);
  if (!watcher || watcher.probing || watcher.listeners.size === 0) return;
  watcher.probing = true;
  const requestId = crypto.randomUUID();
  bridge
    .translateThinking({
      ...watcher.target,
      requestId,
      text: watcher.sample,
      probeOnly: true,
    })
    .then(() => {
      notifyAppleDownloadReady(watcher.target);
    })
    .catch((error: { code?: string } | undefined) => {
      const current = appleDownloadWatchers.get(key);
      if (!current) return;
      current.probing = false;
      if (error?.code !== "translation_downloading") {
        // Stop polling on non-download errors (e.g. unsupported/unavailable).
        if (error?.code === "translation_unavailable" || error?.code === "translation_language") {
          stopAppleWatcher(key);
        }
      }
    });
}

function watchAppleDownload(target: TranslationTarget, sample: string, onReady: () => void): () => void {
  const key = appleWatcherKey(target);
  let watcher = appleDownloadWatchers.get(key);
  if (!watcher) {
    const onFocus = () => probeAppleDownload(key);
    watcher = {
      target,
      sample: sample.slice(0, 240) || "Hello world.",
      listeners: new Set(),
      probing: false,
      onFocus,
    };
    watcher.timer = setInterval(() => probeAppleDownload(key), APPLE_PROBE_INTERVAL_MS);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
    }
    appleDownloadWatchers.set(key, watcher);
  } else if (sample.length > watcher.sample.length) {
    watcher.sample = sample.slice(0, 240);
  }
  watcher.listeners.add(onReady);
  return () => {
    const current = appleDownloadWatchers.get(key);
    if (!current) return;
    current.listeners.delete(onReady);
    if (current.listeners.size === 0) {
      stopAppleWatcher(key);
    }
  };
}

function isAppleDownloading(target: TranslationTarget): boolean {
  return target.provider === "apple" && appleDownloadWatchers.has(appleWatcherKey(target));
}

export function extractTranslationError(error: unknown): { code?: string; message: string } {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    "message" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return {
      code: (error as { code: string }).code,
      message: (error as { message: string }).message,
    };
  }
  return { message: msg("翻译失败，请重试") };
}

export function compactTranslationError(message: string): string {
  if (message.includes("频繁")) return msg("请求过于频繁");
  if (message.includes("超时")) return msg("翻译超时");
  if (message.includes("无法连接") || message.includes("网络")) return msg("网络连接失败");
  if (message.includes("ClaudeGuard") || message.includes("闸门")) return msg("代理未就绪");
  if (message.includes("暂不支持")) return msg("暂不支持此语言");
  if (message.includes("无法识别")) return msg("无法识别语言");
  if (message.includes("语言资源")) return msg("语言资源未就绪");
  if (message.includes("拒绝")) return msg("服务拒绝请求");
  message = localizeBackendMessage(message);
  if (message.length > 16) return message.slice(0, 15) + "…";
  return message;
}

function flightSchedule(flight: SharedFlight): { eligible: boolean; priority: number; order: number } {
  let eligible = false;
  let priority = -Infinity;
  let order = Infinity;
  for (const waiter of flight.waiters) {
    if (waiter.schedule.suspended) continue;
    eligible = true;
    const waiterPriority = waiter.schedule.priority;
    if (waiterPriority > priority || (waiterPriority === priority && waiter.order < order)) {
      priority = waiterPriority;
      order = waiter.order;
    }
  }
  return { eligible, priority, order };
}

export function requestTranslation(
  target: TranslationTarget,
  text: string,
  signal: AbortSignal,
  opts?: { allowDownloadPrompt?: boolean; schedule?: ScheduleState },
): Promise<string> {
  if (signal.aborted) return Promise.reject(signal.reason);

  const allowDownloadPrompt = opts?.allowDownloadPrompt === true;
  const dedupeKey = allowDownloadPrompt ? null : `${targetCacheKey(target)}\0${text}`;
  const schedule = opts?.schedule ?? DEFAULT_SCHEDULE;

  return new Promise<string>((resolve, reject) => {
    let flight = dedupeKey ? inFlight.get(dedupeKey) : undefined;
    if (!flight) {
      const requestId = crypto.randomUUID();
      const created: SharedFlight = {
        key: dedupeKey ?? requestId,
        requestId,
        started: false,
        settled: false,
        waiters: new Set(),
        task: {
          provider: target.provider,
          schedule: () => flightSchedule(created),
          start: () => {
            if (created.settled || created.started) return;
            if (!flightSchedule(created).eligible) return;
            if (runningByProvider[target.provider] >= concurrencyLimit(target.provider)) return;
            queue.delete(created.task);
            created.started = true;
            runningByProvider[target.provider]++;
            const payload = allowDownloadPrompt
              ? { ...target, requestId, text, allowDownloadPrompt: true }
              : { ...target, requestId, text };
            bridge
              .translateThinking(payload)
              .then(
                value => {
                  created.settled = true;
                  if (dedupeKey) inFlight.delete(dedupeKey);
                  if (target.provider === "apple") notifyAppleDownloadReady(target);
                  for (const waiter of [...created.waiters]) {
                    waiter.cleanup();
                    waiter.resolve(value);
                  }
                  created.waiters.clear();
                },
                error => {
                  created.settled = true;
                  if (dedupeKey) inFlight.delete(dedupeKey);
                  for (const waiter of [...created.waiters]) {
                    waiter.cleanup();
                    waiter.reject(error);
                  }
                  created.waiters.clear();
                },
              )
              .finally(() => {
                runningByProvider[target.provider]--;
                drainQueue(target.provider);
              });
          },
        },
      };
      flight = created;
      if (dedupeKey) inFlight.set(dedupeKey, created);
      queue.add(created.task);
    }

    const activeFlight = flight;
    const onAbort = () => {
      activeFlight.waiters.delete(waiter);
      if (activeFlight.waiters.size === 0 && !activeFlight.settled) {
        activeFlight.settled = true;
        if (dedupeKey) inFlight.delete(dedupeKey);
        if (!queue.delete(activeFlight.task) && activeFlight.started) {
          void bridge.cancelTranslation(activeFlight.requestId).catch(() => {});
        }
      }
      reject(signal.reason);
    };
    const waiter: FlightWaiter = {
      resolve,
      reject,
      cleanup: () => signal.removeEventListener("abort", onAbort),
      schedule,
      order: nextOrder++,
    };
    activeFlight.waiters.add(waiter);
    signal.addEventListener("abort", onAbort, { once: true });
    if (!schedule.suspended && !activeFlight.started) {
      drainQueue(target.provider);
    }
  });
}

export interface TranslationView {
  source: string;
  text: string;
  translating?: boolean;
  translated?: boolean;
  partialError?: boolean;
  downloading?: boolean;
  error?: string;
}

export class TranslationStream {
  private controller = new AbortController();
  private source = "";
  private consumed = 0;
  private parts: string[] = [];
  private translatedIndices = new Set<number>();
  private failedIndices = new Set<number>();
  private pending = 0;
  private done = false;
  private idle?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private unwatchApple?: () => void;
  private downloading = false;
  private errorMessage?: string;
  private allowDownloadPrompt: boolean;
  private schedule: ScheduleState;
  private readonly prefix: string;

  constructor(
    private target: TranslationTarget,
    private publish: (view: TranslationView) => void,
    options?: { allowDownloadPrompt?: boolean; priority?: number; suspended?: boolean },
  ) {
    this.prefix = targetCacheKey(target);
    this.allowDownloadPrompt = options?.allowDownloadPrompt === true;
    this.schedule = {
      priority: options?.priority ?? 0,
      suspended: options?.suspended === true,
    };
  }

  private applyBlockCache(source: string): boolean {
    const saved = readCache(this.prefix + "block:" + source);
    if (saved === undefined) return false;
    this.consumed = source.length;
    this.parts = [saved];
    this.translatedIndices.clear();
    if (saved !== source) this.translatedIndices.add(0);
    this.publish({
      source,
      text: saved,
      translating: false,
      translated: saved !== source,
    });
    return true;
  }

  setSchedule(opts: { priority?: number; suspended?: boolean }) {
    const prevSuspended = this.schedule.suspended;
    const prevPriority = this.schedule.priority;
    if (opts.priority !== undefined) this.schedule.priority = opts.priority;
    if (opts.suspended !== undefined) this.schedule.suspended = opts.suspended;
    if (this.controller.signal.aborted) return;
    if (!this.schedule.suspended && (prevSuspended || this.schedule.priority > prevPriority)) {
      drainQueue(this.target.provider);
    }
    if (this.schedule.suspended && !prevSuspended) {
      clearTimeout(this.idle);
      clearTimeout(this.deadline);
      this.idle = undefined;
      this.deadline = undefined;
      this.emit();
    } else if (!this.schedule.suspended && prevSuspended) {
      if (this.downloading) return;
      if (this.done && !this.consumed && this.source && this.applyBlockCache(this.source)) {
        return;
      }
      if (!this.allowDownloadPrompt && isAppleDownloading(this.target)) {
        if (this.source) this.enterAppleDownloading(this.source);
        return;
      }
      if (this.source.length > this.consumed || (this.done && this.consumed === 0 && this.source.length > 0)) {
        this.flush(this.done);
      } else {
        this.emit();
      }
    }
  }

  cancel() {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    this.idle = undefined;
    this.deadline = undefined;
    this.unwatchApple?.();
    this.unwatchApple = undefined;
    this.controller.abort();
  }

  update(source: string, done: boolean) {
    if (!source.startsWith(this.source)) {
      this.reset();
    }
    this.source = source;
    this.done = done;
    if (this.controller.signal.aborted) return;
    if (done && !this.consumed && this.applyBlockCache(source)) {
      return;
    }
    if (this.schedule.suspended) return;
    if (!this.allowDownloadPrompt && isAppleDownloading(this.target)) {
      this.enterAppleDownloading(source);
      return;
    }
    this.flush(done);
  }

  private reset() {
    this.cancel();
    this.controller = new AbortController();
    this.consumed = 0;
    this.pending = 0;
    this.parts = [];
    this.translatedIndices.clear();
    this.failedIndices.clear();
    this.downloading = false;
    this.errorMessage = undefined;
  }

  private enterAppleDownloading(sample: string) {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    this.idle = undefined;
    this.deadline = undefined;
    this.controller.abort();
    this.pending = 0;
    this.downloading = true;
    this.errorMessage = undefined;
    this.unwatchApple?.();
    this.unwatchApple = watchAppleDownload(this.target, sample, () => {
      if (!this.downloading) return;
      const currentSource = this.source;
      const currentDone = this.done;
      this.allowDownloadPrompt = false;
      this.reset();
      this.source = currentSource;
      this.done = currentDone;
      if (!this.schedule.suspended) this.flush(currentDone);
    });
    this.emit();
  }

  private flush(force: boolean) {
    clearTimeout(this.idle);
    this.idle = undefined;
    const rest = this.source.slice(this.consumed);
    // Completed blocks translate by whole paragraphs for better quality and far fewer requests.
    const paragraphMode = this.target.provider === "custom" || (this.done && this.consumed === 0);
    const segments = splitSegments(rest, paragraphMode, force);

    for (const segment of segments) {
      this.consumed += segment.length;
      const index = this.parts.push(segment) - 1;
      const input = segment.trim();
      if (!input) continue;
      const key = this.prefix + "part:" + input;
      const saved = readCache(key);
      if (saved !== undefined) {
        this.parts[index] = segment.replace(input, () => saved);
        if (saved !== input) this.translatedIndices.add(index);
        continue;
      }
      const task = prepare(input);
      if (!task) continue;
      const { signal } = this.controller;
      const usePrompt = this.allowDownloadPrompt;
      this.allowDownloadPrompt = false;
      this.pending++;
      this.translateSegment(segment, input, index, key, task, signal, usePrompt);
    }

    if (segments.length || force) {
      clearTimeout(this.deadline);
      this.deadline = undefined;
    }
    if (!force && this.source.length > this.consumed && !this.downloading) {
      const delay = { apple: 260, bing: 380, google: 420, custom: 900 }[this.target.provider];
      this.idle = setTimeout(() => this.flush(true), delay);
      this.deadline ??= setTimeout(() => this.flush(true), 1400);
    }
    this.emit();
  }

  private translateSegment(
    segment: string,
    input: string,
    index: number,
    cacheKey: string,
    task: NonNullable<ReturnType<typeof prepare>>,
    signal: AbortSignal,
    allowDownloadPrompt: boolean,
  ) {
    requestTranslation(this.target, task.masked, signal, { allowDownloadPrompt, schedule: this.schedule })
      .then(async result => {
        if (signal.aborted) return;
        let translated: string;
        try {
          translated = task.restore(result);
        } catch {
          // If the translation engine damaged placeholders and the segment has no code block,
          // gracefully fall back to translating the plain text once instead of failing the whole block.
          if (task.hasPlaceholders && !task.hasCode) {
            try {
              translated = (await requestTranslation(this.target, input, signal, { schedule: this.schedule })).trim() || input;
            } catch {
              translated = input;
            }
          } else {
            translated = input;
          }
          if (signal.aborted) return;
        }
        remember(cacheKey, translated);
        this.parts[index] = segment.replace(input, () => translated);
        if (translated !== input) this.translatedIndices.add(index);
        this.pending = Math.max(0, this.pending - 1);
        this.emit();
      })
      .catch(error => {
        if (signal.aborted) return;
        const parsed = extractTranslationError(error);
        if (parsed.code === "translation_downloading" && this.target.provider === "apple") {
          this.enterAppleDownloading(input);
          return;
        }
        this.pending = Math.max(0, this.pending - 1);
        this.failedIndices.add(index);
        this.errorMessage = parsed.message;
        // Stop pending follow-up work on hard errors while preserving already translated segments.
        if (
          parsed.code === "translation_rate_limited" ||
          parsed.code === "translation_auth" ||
          parsed.code === "guard_unreachable" ||
          parsed.code === "gate_closed" ||
          parsed.code === "guard_rejected" ||
          parsed.code === "translation_unavailable" ||
          parsed.code === "translation_profile" ||
          parsed.code === "translation_profile_changed" ||
          parsed.code === "translation_model"
        ) {
          clearTimeout(this.idle);
          clearTimeout(this.deadline);
          this.idle = undefined;
          this.deadline = undefined;
          this.controller.abort();
          this.pending = 0;
        } else if (this.translatedIndices.size === 0) {
          clearTimeout(this.idle);
          clearTimeout(this.deadline);
          this.idle = undefined;
          this.deadline = undefined;
          this.controller.abort();
          this.pending = 0;
        }
        this.emit();
      });
  }

  private emit() {
    const joined = joinSegments(this.parts, this.target.targetLanguage);
    const tail = this.source.slice(this.consumed);
    const text = tail ? joinSegments([joined, tail], this.target.targetLanguage) : joined;
    const translated = this.translatedIndices.size > 0 && text !== this.source;
    const translating = !this.downloading && !this.schedule.suspended && (this.pending > 0 || this.idle !== undefined);
    const hasError = this.failedIndices.size > 0 && !!this.errorMessage;
    if (this.done && this.source && !tail && !this.pending && !hasError && !this.downloading) {
      remember(this.prefix + "block:" + this.source, text);
    }
    this.publish({
      source: this.source,
      text: hasError && !translated ? this.source : text,
      translating,
      translated,
      partialError: hasError && translated,
      downloading: this.downloading || undefined,
      error: hasError ? this.errorMessage : undefined,
    });
  }
}

export function resetTranslationStateForTests() {
  cache.clear();
  queue.clear();
  inFlight.clear();
  nextOrder = 0;
  runningByProvider.apple = 0;
  runningByProvider.bing = 0;
  runningByProvider.google = 0;
  runningByProvider.custom = 0;
  for (const key of [...appleDownloadWatchers.keys()]) {
    stopAppleWatcher(key);
  }
}
