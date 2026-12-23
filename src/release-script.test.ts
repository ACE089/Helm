import { describe, expect, it } from "vitest";

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

interface NodeTools {
  fs: {
    readFileSync: (path: string, encoding: "utf8") => string;
    statSync: (path: string) => { mode: number };
  };
  path: {
    resolve: (...segments: string[]) => string;
  };
  url: {
    fileURLToPath: (url: URL) => string;
  };
  cp: {
    spawnSync: (
      cmd: string,
      args: string[],
      options: { cwd?: string; encoding: "utf8"; env?: Record<string, string | undefined> },
    ) => ExecResult;
  };
}

let cachedTools: NodeTools | null = null;

async function getNodeTools(): Promise<NodeTools> {
  if (cachedTools) return cachedTools;
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const urlMod = "node:url";
  const cpMod = "node:child_process";
  const [fs, path, url, cp] = await Promise.all([
    import(/* @vite-ignore */ fsMod),
    import(/* @vite-ignore */ pathMod),
    import(/* @vite-ignore */ urlMod),
    import(/* @vite-ignore */ cpMod),
  ]);
  cachedTools = { fs, path, url, cp } as NodeTools;
  return cachedTools;
}

async function repoRoot(): Promise<string> {
  const { path, url } = await getNodeTools();
  return path.resolve(url.fileURLToPath(new URL("..", import.meta.url)));
}

async function parseYamlFile(filePath: string): Promise<Record<string, unknown>> {
  const { cp } = await getNodeTools();

  const py = cp.spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, sys, yaml",
        "def norm(v):",
        "  if isinstance(v, dict): return {str(k): norm(val) for k, val in v.items()}",
        "  if isinstance(v, list): return [norm(x) for x in v]",
        "  return v",
        "with open(sys.argv[1], 'r', encoding='utf-8') as f:",
        "  print(json.dumps(norm(yaml.safe_load(f))))",
      ].join("\n"),
      filePath,
    ],
    { encoding: "utf8" },
  );
  if (py.status === 0 && py.stdout.trim()) {
    return JSON.parse(py.stdout) as Record<string, unknown>;
  }

  const rb = cp.spawnSync(
    "ruby",
    [
      "-ryaml",
      "-rjson",
      "-e",
      [
        "def norm(v)",
        "  case v",
        "  when Hash then v.each_with_object({}) { |(k, val), acc| acc[k.to_s] = norm(val) }",
        "  when Array then v.map { |x| norm(x) }",
        "  else v",
        "  end",
        "end",
        "puts JSON.generate(norm(YAML.load_file(ARGV[0])))",
      ].join("; "),
      filePath,
    ],
    { encoding: "utf8" },
  );
  if (rb.status === 0 && rb.stdout.trim()) {
    return JSON.parse(rb.stdout) as Record<string, unknown>;
  }

  throw new Error(
    `Failed to parse YAML ${filePath}: python3=${py.stderr.trim() || py.status}, ruby=${rb.stderr.trim() || rb.status}`,
  );
}

describe("release scripts and CI workflows", () => {
  it("passes bash syntax checks for release-local.sh and tauri.sh and marks release-local.sh executable", async () => {
    const { cp, fs, path } = await getNodeTools();
    const root = await repoRoot();
    const releaseScript = path.resolve(root, "scripts/release-local.sh");
    const tauriScript = path.resolve(root, "scripts/tauri.sh");

    expect(fs.statSync(releaseScript).mode & 0o111).not.toBe(0);

    const checkRelease = cp.spawnSync("bash", ["-n", releaseScript], { encoding: "utf8" });
    expect(checkRelease.status).toBe(0);
    expect(checkRelease.stderr).toBe("");

    const checkTauri = cp.spawnSync("bash", ["-n", tauriScript], { encoding: "utf8" });
    expect(checkTauri.status).toBe(0);
    expect(checkTauri.stderr).toBe("");
  });

  it("exits 0 on --help and documents all release options", async () => {
    const { cp, path } = await getNodeTools();
    const root = await repoRoot();
    const releaseScript = path.resolve(root, "scripts/release-local.sh");

    const res = cp.spawnSync("bash", [releaseScript, "--help"], {
      cwd: root,
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    for (const flag of [
      "--version",
      "--bump-commit",
      "--skip-tests",
      "--dry-run",
      "--repo",
      "--out-dir",
      "--no-push",
      "TAURI_SIGNING_PUBLIC_KEY",
      "TAURI_SIGNING_PRIVATE_KEY",
      "GITHUB_TOKEN",
      "HELM_RELEASE_CACHE_DIR",
    ]) {
      expect(res.stdout).toContain(flag);
    }
  });

  it("rejects missing, invalid version strings, and unknown flags cleanly", async () => {
    const { cp, path } = await getNodeTools();
    const root = await repoRoot();
    const releaseScript = path.resolve(root, "scripts/release-local.sh");

    const missing = cp.spawnSync("bash", [releaseScript], {
      cwd: root,
      encoding: "utf8",
    });
    expect(missing.status).not.toBe(0);
    expect(missing.stdout).toContain("@@STAGE preflight error");
    expect(missing.stdout).toContain("@@ERROR");

    for (const badVersion of ["1.2.3", "v01.2.3", "v1.2", "v1.2.3-rc.1", "v1.2.3+build", "latest"]) {
      const res = cp.spawnSync("bash", [releaseScript, "--version", badVersion], {
        cwd: root,
        encoding: "utf8",
      });
      expect(res.status, `expected ${badVersion} to fail`).not.toBe(0);
      expect(res.stdout).toContain("@@STAGE preflight error");
      expect(res.stdout).toContain("@@ERROR");
    }

    const unknown = cp.spawnSync("bash", [releaseScript, "--nonexistent-flag"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(unknown.status).not.toBe(0);
    expect(unknown.stdout).toContain("@@ERROR");
  });

  it("validates release.yml preflight skip guard and runner fallback structure", async () => {
    const { path } = await getNodeTools();
    const root = await repoRoot();
    const workflowPath = path.resolve(root, ".github/workflows/release.yml");
    const doc = await parseYamlFile(workflowPath);

    const jobs = doc.jobs as Record<string, Record<string, unknown>>;
    expect(jobs).toBeDefined();

    const preflight = jobs.preflight;
    expect(preflight).toBeDefined();
    expect(preflight["runs-on"]).toBe("ubuntu-latest");
    expect((preflight.permissions as Record<string, unknown>)?.contents).toBe("read");
    expect((preflight.outputs as Record<string, unknown>)?.already_published).toContain("already_published");

    const preflightSteps = preflight.steps as Array<Record<string, unknown>>;
    const preflightRuns = preflightSteps
      .map((s) => (typeof s.run === "string" ? s.run : ""))
      .join("\n");
    expect(preflightRuns).toContain("/releases/tags/${GITHUB_REF_NAME}");
    expect(preflightRuns).toContain("already_published=true");
    expect(preflightRuns).toContain("node scripts/release.mjs config");
    expect(preflightRuns).toContain("bash scripts/check-release.sh");
    expect(preflightRuns).toContain("pnpm install --frozen-lockfile");
    expect(preflightRuns).toContain("pnpm typecheck");
    expect(preflightRuns).toContain("pnpm test");

    const build = jobs.build;
    expect(build.needs).toBe("preflight");
    expect(String(build.if)).toContain("needs.preflight.outputs.already_published != 'true'");
    expect(String(build["runs-on"])).toContain("macos-15-intel");

    const fallback = jobs["build-fallback"];
    expect(fallback.needs).toEqual(["preflight", "build"]);
    expect(fallback["runs-on"]).toBe("macos-26-intel");
    expect(String(fallback.if)).toContain("needs.preflight.result == 'success'");
    expect(String(fallback.if)).toContain("needs.preflight.outputs.already_published != 'true'");

    const fallbackArm = jobs["build-fallback-arm64"];
    expect(fallbackArm.needs).toEqual(["preflight", "build", "build-fallback"]);
    expect(fallbackArm["runs-on"]).toBe("macos-15");
    expect(String(fallbackArm.if)).toContain("needs.preflight.result == 'success'");
    expect(String(fallbackArm.if)).toContain("needs.preflight.outputs.already_published != 'true'");

    const publish = jobs.publish;
    expect(publish.needs).toEqual(["preflight", "build", "build-fallback", "build-fallback-arm64"]);
    expect(String(publish.if)).toContain("needs.preflight.result == 'success'");
    expect(String(publish.if)).toContain("needs.preflight.outputs.already_published != 'true'");
  });

  it("validates build-macos-release action caching, deduplicated tests, and private key scoping", async () => {
    const { path } = await getNodeTools();
    const root = await repoRoot();
    const actionPath = path.resolve(root, ".github/actions/build-macos-release/action.yml");
    const doc = await parseYamlFile(actionPath);

    const runs = doc.runs as { using: string; steps: Array<Record<string, unknown>> };
    expect(runs.using).toBe("composite");

    const rustCacheStep = runs.steps.find(
      (s) => typeof s.uses === "string" && s.uses.startsWith("Swatinem/rust-cache@"),
    );
    expect(rustCacheStep).toBeDefined();
    expect((rustCacheStep?.with as Record<string, unknown>)?.["save-if"]).toBe("true");

    const testStep = runs.steps.find((s) => s.name === "Test");
    expect(testStep).toBeDefined();
    expect(String(testStep?.run)).toContain("cargo test --locked --offline");
    expect(String(testStep?.run)).not.toContain("pnpm test");

    const stepsTouchingPrivateKey = runs.steps.filter((s) =>
      JSON.stringify(s).includes("TAURI_SIGNING_PRIVATE_KEY") ||
      JSON.stringify(s).includes("signing-private-key"),
    );
    expect(stepsTouchingPrivateKey).toHaveLength(1);
    expect(stepsTouchingPrivateKey[0]?.name).toBe("Sign the updater archive");
    const signEnv = stepsTouchingPrivateKey[0]?.env as Record<string, unknown>;
    expect(signEnv?.TAURI_SIGNING_PRIVATE_KEY).toBe("${{ inputs.signing-private-key }}");
    expect(signEnv?.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe(
      "${{ inputs.signing-private-key-password }}",
    );
  });
});
