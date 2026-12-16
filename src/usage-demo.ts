import type { HarnessId } from "./harness";
import type { UsageBucket } from "./usage";

const noise = (n: number) => {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
};
const peak = (hour: number, at: number, width: number) => Math.exp(-(((hour - at) / width) ** 2));

const SCALE: Record<string, number> = { claude: 5.2e6, codex: 2.8e6, pi: 1.4e6 };
const MODELS: Record<string, string[]> = {
  claude: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
  codex: ["gpt-5.4", "gpt-5.3-codex", "gpt-5-mini"],
  pi: ["claude-sonnet-4-6", "gemini-3-pro", "local-custom"],
};
const PROJECTS = ["atlas", "studio", "field-notes", "shared-lib"];
const DAYS = 371;

export function demoUsage(now: number, agents: HarnessId[], seed: number): UsageBucket[] {
  const rows: UsageBucket[] = [];
  const today = new Date(now);
  agents.forEach((agent, a) => {
    const models = MODELS[agent] ?? ["claude-sonnet-4-6"];
    for (let i = 0; i < DAYS; i++) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const age = DAYS - i;
      const dow = day.getDay();
      const weekend = dow === 0 || dow === 6;
      const skip = noise(age * 3.1 + a * 17 + seed) < (weekend ? 0.7 : 0.1) + (a === 2 ? 0.2 : 0);
      if (skip || (a > 0 && age < 40 * a)) continue;
      const slow = 0.5 + 0.5 * Math.sin(age / (23 + a * 9) + a * 2.3 + seed) * Math.sin(age / 61 + seed);
      const burst = noise(Math.floor(age / 4) * 7.7 + a * 31 + seed) > 0.82 ? 2.6 : 1;
      const level = (SCALE[agent] ?? 1e6) * (0.12 + Math.abs(slow)) * burst * (0.4 + 1.2 * noise(i + a * 91 + seed));
      const late = noise(age + a) > 0.8 ? 1 : 0;
      const weights = Array.from({ length: 96 }, (_, q) => {
        const hour = q / 4;
        return peak(hour, 15.5, 2.2) + 0.6 * peak(hour, 10.5, 1.6) + (0.35 + late) * peak(hour, 21.5, 1.8) + 0.02;
      });
      const sum = weights.reduce((x, y) => x + y, 0);
      weights.forEach((w, q) => {
        if (noise(i * 96 + q + a * 7) >= Math.min(0.9, w * 0.8)) return;
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, q * 15).getTime();
        if (at > now) return;
        const tokens = Math.round(((level * w) / sum / Math.min(0.9, w * 0.8)) * (0.6 + noise(q + i)));
        if (tokens <= 0) return;
        const r = noise(i * 31 + q * 13 + a);
        const cacheRate = 0.86 + r * 0.09;
        const cacheRead = Math.round(tokens * cacheRate);
        const output = Math.max(1, Math.round(tokens * (0.012 + r * 0.014)));
        const cacheWrite = agent === "claude" ? Math.round(tokens * 0.015) : 0;
        const input = Math.max(1, tokens - cacheRead - output - cacheWrite);
        const total = input + output + cacheRead + cacheWrite;
        const model = models[Math.floor(noise(i * 7 + q + a * 19) * models.length)] ?? models[0];
        const project = PROJECTS[Math.floor(noise(i * 11 + a * 5 + Math.floor(q / 8)) * PROJECTS.length)] ?? PROJECTS[0];
        const requests = Math.max(1, Math.round(total / 125_000));
        rows.push({ at, agent, tokens: total, input, output, cacheRead, cacheWrite, requests, model, project });
      });
    }
  });
  return rows;
}
