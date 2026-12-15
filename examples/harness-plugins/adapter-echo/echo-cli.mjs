// A stand-in for a CLI that reads from stdin and streams to stdout.
import { setTimeout } from "node:timers/promises";

process.stdin.setEncoding("utf8");
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { text, settings } = JSON.parse(input);
const prefix = typeof settings.prefix === "string" ? settings.prefix : "Echo";
const body = settings.uppercase ? text.toUpperCase() : text;
process.stdout.write(`${prefix} · `);
await setTimeout(text === "wait-for-cancel" ? 10_000 : 30);
process.stdout.write(`${body}${settings.punctuation === "!" ? "!" : ""}`);
