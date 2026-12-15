import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readPluginSettings, serve } from "./sdk.mjs";

const echoCli = fileURLToPath(new URL("./echo-cli.mjs", import.meta.url));
const settings = readPluginSettings();

function runEcho({ cwd, text, signal, emitText }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [echoCli], {
      cwd,
      signal,
      stdio: ["pipe", "pipe", "inherit"],
    });
    let failure;
    let forceStop;
    const stop = () => { forceStop = setTimeout(() => child.kill("SIGKILL"), 1000); };
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", (error) => { failure = error; });
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") failure = error;
    });
    child.stdout.setEncoding("utf8").on("data", emitText);
    child.on("close", (code) => {
      signal.removeEventListener("abort", stop);
      clearTimeout(forceStop);
      if (signal.aborted) resolve();
      else if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error(`Echo CLI exited with status ${code}`));
    });
    child.stdin.end(JSON.stringify({ text, settings }));
  });
}

serve({
  agentInfo: { name: "helm-echo-example", title: "Echo", version: "1.0.0" },
  onPrompt: runEcho,
});
