import { describe, expect, it } from "vitest";

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

interface NodeBufferStatic {
  from: (input: string | Uint8Array | number[], encoding?: string) => Uint8Array & {
    toString: (encoding?: string) => string;
    subarray: (start?: number, end?: number) => Uint8Array;
  };
  concat: (list: Uint8Array[]) => Uint8Array & {
    toString: (encoding?: string) => string;
  };
}

interface NodeTools {
  Buffer: NodeBufferStatic;
  env: Record<string, string | undefined>;
  fs: {
    mkdtempSync: (prefix: string) => string;
    readFileSync: (path: string, encoding: "utf8") => string;
    rmSync: (path: string, options: { recursive: boolean; force: boolean }) => void;
    writeFileSync: (path: string, content: string | Uint8Array) => void;
  };
  os: {
    tmpdir: () => string;
  };
  path: {
    join: (...segments: string[]) => string;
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
  crypto: {
    createHash: (alg: string) => { update: (data: Uint8Array) => { digest: () => Uint8Array } };
    generateKeyPairSync: (type: "ed25519") => {
      publicKey: { export: (opts: { format: "der"; type: "spki" }) => Uint8Array };
      privateKey: unknown;
    };
    sign: (alg: null, data: Uint8Array, key: unknown) => Uint8Array;
  };
}

let cachedTools: NodeTools | null = null;

async function getNodeTools(): Promise<NodeTools> {
  if (cachedTools) return cachedTools;
  const fsMod = "node:fs";
  const osMod = "node:os";
  const pathMod = "node:path";
  const urlMod = "node:url";
  const cpMod = "node:child_process";
  const cryptoMod = "node:crypto";
  const bufferMod = "node:buffer";
  const processMod = "node:process";
  const [fs, os, path, url, cp, crypto, buffer, proc] = await Promise.all([
    import(/* @vite-ignore */ fsMod),
    import(/* @vite-ignore */ osMod),
    import(/* @vite-ignore */ pathMod),
    import(/* @vite-ignore */ urlMod),
    import(/* @vite-ignore */ cpMod),
    import(/* @vite-ignore */ cryptoMod),
    import(/* @vite-ignore */ bufferMod),
    import(/* @vite-ignore */ processMod),
  ]);
  cachedTools = {
    Buffer: buffer.Buffer,
    env: proc.env,
    fs,
    os,
    path,
    url,
    cp,
    crypto,
  } as unknown as NodeTools;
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
  it("passes bash syntax checks for tauri.sh and create-dmg.sh", async () => {
    const { cp, fs, path } = await getNodeTools();
    const root = await repoRoot();

    for (const rel of ["scripts/tauri.sh", "scripts/create-dmg.sh"]) {
      const scriptPath = path.resolve(root, rel);
      const check = cp.spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" });
      expect(check.status).toBe(0);
      expect(check.stderr).toBe("");
    }

    const dmgScript = fs.readFileSync(path.resolve(root, "scripts/create-dmg.sh"), "utf8");
    expect(dmgScript).toContain("hdiutil create");
    expect(dmgScript).toContain("-srcfolder");
    expect(dmgScript).toContain("hdiutil verify");
    expect(dmgScript).toContain("ln -s /Applications");
  });

  it("verifies signed release manifests and rejects tampered archives or version mismatches", async () => {
    const { Buffer: NodeBuffer, cp, crypto, env: baseEnv, fs, os, path } = await getNodeTools();
    const root = await repoRoot();
    const script = path.resolve(root, "scripts/release.mjs");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-release-test-"));

    try {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
      const spki = NodeBuffer.from(publicKey.export({ format: "der", type: "spki" }));
      const rawPub = spki.subarray(spki.length - 32);
      const keyId = NodeBuffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
      const pubPayload = NodeBuffer.concat([NodeBuffer.from("Ed", "ascii"), keyId, rawPub]).toString("base64");
      const encodedPubkey = NodeBuffer.from(
        `untrusted comment: minisign public key: test\n${pubPayload}\n`,
        "utf8",
      ).toString("base64");

      const signArchive = (archiveBytes: Uint8Array, trustedComment: string, alg = "ED") => {
        const msg = alg === "ED" ? crypto.createHash("blake2b512").update(archiveBytes).digest() : archiveBytes;
        const sig = NodeBuffer.from(crypto.sign(null, msg, privateKey));
        const globalSig = NodeBuffer.from(
          crypto.sign(null, NodeBuffer.concat([sig, NodeBuffer.from(trustedComment, "utf8")]), privateKey),
        );
        const sigPayload = NodeBuffer.concat([NodeBuffer.from(alg, "ascii"), keyId, sig]).toString("base64");
        return NodeBuffer.from(
          `untrusted comment: test\n${sigPayload}\ntrusted comment: ${trustedComment}\n${globalSig.toString("base64")}\n`,
          "utf8",
        ).toString("base64");
      };

      const archive = NodeBuffer.from("fake-helm-tar-gz-payload", "utf8");
      const archivePath = path.join(tmpDir, "Helm.app.tar.gz");
      const sigPath = path.join(tmpDir, "Helm.app.tar.gz.sig");
      fs.writeFileSync(archivePath, archive);
      fs.writeFileSync(sigPath, signArchive(archive, "timestamp:1700000000\tfile:Helm.app.tar.gz\tversion:0.2.9"));

      const env = {
        ...baseEnv,
        GITHUB_REPOSITORY: "example/Helm",
        GITHUB_REF_NAME: "v0.2.9",
        TAURI_SIGNING_PUBLIC_KEY: encodedPubkey,
      };

      const cfg = cp.spawnSync("node", [script, "config"], { encoding: "utf8", env });
      expect(cfg.status).toBe(0);
      expect(JSON.parse(cfg.stdout).version).toBe("0.2.9");

      const man = cp.spawnSync("node", [script, "manifest", tmpDir], { encoding: "utf8", env });
      expect(man.status).toBe(0);

      const ok = cp.spawnSync("node", [script, "verify", tmpDir], { encoding: "utf8", env });
      expect(ok.status).toBe(0);

      // Tampering with the archive must fail verification.
      fs.writeFileSync(archivePath, NodeBuffer.from("tampered-payload", "utf8"));
      const tampered = cp.spawnSync("node", [script, "verify", tmpDir], { encoding: "utf8", env });
      expect(tampered.status).not.toBe(0);
      expect(tampered.stderr).toContain("signature verification failed");

      // Wrong version in trusted comment must fail verification.
      fs.writeFileSync(archivePath, archive);
      fs.writeFileSync(sigPath, signArchive(archive, "timestamp:1700000000\tfile:Helm.app.tar.gz\tversion:0.2.8"));
      expect(cp.spawnSync("node", [script, "manifest", tmpDir], { encoding: "utf8", env }).status).toBe(0);
      const wrongVersion = cp.spawnSync("node", [script, "verify", tmpDir], { encoding: "utf8", env });
      expect(wrongVersion.status).not.toBe(0);
      expect(wrongVersion.stderr).toContain("version:0.2.9");

      // Legacy non-prehashed signatures must be rejected.
      fs.writeFileSync(sigPath, signArchive(archive, "timestamp:1700000000\tfile:Helm.app.tar.gz\tversion:0.2.9", "Ed"));
      expect(cp.spawnSync("node", [script, "manifest", tmpDir], { encoding: "utf8", env }).status).toBe(0);
      const legacy = cp.spawnSync("node", [script, "verify", tmpDir], { encoding: "utf8", env });
      expect(legacy.status).not.toBe(0);
      expect(legacy.stderr).toContain("Unsupported minisign signature algorithm");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates check.yml parallel Apple Silicon jobs and deterministic cache keys", async () => {
    const { path } = await getNodeTools();
    const root = await repoRoot();
    const checkPath = path.resolve(root, ".github/workflows/check.yml");
    const doc = await parseYamlFile(checkPath);

    expect((doc.env as Record<string, unknown>)?.HELM_CI_TMPDIR).toBe("/tmp/helm-ci-tmp");
    expect((doc.env as Record<string, unknown>)?.TMPDIR).toBeUndefined();

    const jobs = doc.jobs as Record<string, Record<string, unknown>>;
    expect(jobs.frontend?.["runs-on"]).toBe("ubuntu-latest");
    expect(jobs["rust-test"]?.["runs-on"]).toBe("macos-15");
    expect(jobs.build?.["runs-on"]).toBe("macos-15");

    const buildMatrix = (
      (jobs.build?.strategy as Record<string, unknown>)?.matrix as Record<string, unknown>
    )?.target;
    expect(buildMatrix).toEqual(["aarch64-apple-darwin", "x86_64-apple-darwin"]);

    const testCache = (jobs["rust-test"]?.steps as Array<Record<string, unknown>>).find(
      (s) => typeof s.uses === "string" && s.uses.startsWith("Swatinem/rust-cache@"),
    );
    expect((testCache?.with as Record<string, unknown>)?.["shared-key"]).toBe("helm-macos-15-test");

    const buildCache = (jobs.build?.steps as Array<Record<string, unknown>>).find(
      (s) => typeof s.uses === "string" && s.uses.startsWith("Swatinem/rust-cache@"),
    );
    expect((buildCache?.with as Record<string, unknown>)?.["shared-key"]).toBe(
      "helm-macos-15-${{ matrix.target }}",
    );
  });

  it("validates release.yml parallel Apple Silicon pipeline, DMG script, fallback, and private key isolation", async () => {
    const { path } = await getNodeTools();
    const root = await repoRoot();
    const workflowPath = path.resolve(root, ".github/workflows/release.yml");
    const doc = await parseYamlFile(workflowPath);

    expect((doc.env as Record<string, unknown>)?.HELM_CI_TMPDIR).toBe("/tmp/helm-ci-tmp");
    expect((doc.env as Record<string, unknown>)?.TMPDIR).toBeUndefined();

    const jobs = doc.jobs as Record<string, Record<string, unknown>>;
    expect(jobs).toBeDefined();

    const preflight = jobs.preflight;
    expect(preflight["runs-on"]).toBe("ubuntu-latest");
    expect((preflight.permissions as Record<string, unknown>)?.contents).toBe("read");
    expect((preflight.outputs as Record<string, unknown>)?.already_published).toContain("already_published");

    const preflightRuns = (preflight.steps as Array<Record<string, unknown>>)
      .map((s) => (typeof s.run === "string" ? s.run : ""))
      .join("\n");
    expect(preflightRuns).toContain("/releases/tags/${GITHUB_REF_NAME}");
    expect(preflightRuns).toContain("already_published=true");
    expect(preflightRuns).toContain("node scripts/release.mjs config");
    expect(preflightRuns).toContain("bash scripts/check-release.sh");

    // Primary parallel jobs share main's per-target macos-15 caches and never touch private signing keys.
    expect(jobs.frontend?.needs).toBe("preflight");
    expect(jobs["rust-test"]?.needs).toBe("preflight");
    expect(jobs["build-arm64"]?.needs).toBe("preflight");
    expect(jobs["build-x86_64"]?.needs).toBe("preflight");
    expect(String(jobs["build-arm64"]?.["runs-on"])).toContain("macos-15");
    expect(String(jobs["build-x86_64"]?.["runs-on"])).toContain("macos-15");

    for (const nonSigningJob of ["preflight", "frontend", "rust-test", "build-arm64", "build-x86_64", "publish"]) {
      expect(JSON.stringify(jobs[nonSigningJob])).not.toContain("TAURI_SIGNING_PRIVATE_KEY");
    }

    for (const [jobName, job] of Object.entries(jobs)) {
      expect(JSON.stringify(job.env ?? {}), `job ${jobName} env must not use runner context`).not.toContain(
        "runner.",
      );
    }

    const pkg = jobs.package;
    expect(pkg.needs).toEqual(["preflight", "frontend", "rust-test", "build-arm64", "build-x86_64"]);
    const pkgSteps = pkg.steps as Array<Record<string, unknown>>;
    const pkgRuns = pkgSteps.map((s) => (typeof s.run === "string" ? s.run : "")).join("\n");
    expect(pkgRuns).toContain("lipo -create");
    expect(pkgRuns).toContain("bash scripts/create-dmg.sh");
    expect(pkgRuns).toContain("node scripts/release.mjs verify");
    expect(pkgRuns).not.toContain("--bundles app,dmg");

    const pkgSigningSteps = pkgSteps.filter((s) => JSON.stringify(s).includes("TAURI_SIGNING_PRIVATE_KEY"));
    expect(pkgSigningSteps).toHaveLength(1);
    expect(pkgSigningSteps[0]?.name).toBe("Sign the updater archive");

    const fallback = jobs["build-fallback"];
    expect(fallback["runs-on"]).toBe("macos-26");
    expect(String(fallback.if)).toContain("needs.preflight.result == 'success'");
    expect(String(fallback.if)).toContain("needs.frontend.result == 'success'");
    expect(String(fallback.if)).toContain("needs.package.result != 'success'");

    const fallbackIntel = jobs["build-fallback-intel"];
    expect(fallbackIntel["runs-on"]).toBe("macos-15-intel");
    expect(String(fallbackIntel.if)).toContain("needs.build-fallback.outputs.acquired != 'true'");

    const publish = jobs.publish;
    expect(publish.needs).toEqual(["preflight", "frontend", "package", "build-fallback", "build-fallback-intel"]);
    expect(String(publish.if)).toContain("needs.package.result == 'success'");
  });

  it("validates build-macos-release fallback action uses direct DMG creation and scopes private key", async () => {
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

    const allRuns = runs.steps.map((s) => (typeof s.run === "string" ? s.run : "")).join("\n");
    expect(allRuns).toContain("--bundles app");
    expect(allRuns).not.toContain("--bundles app,dmg");
    expect(allRuns).toContain("bash scripts/create-dmg.sh");
    expect(allRuns).toContain("node scripts/release.mjs verify");

    const testStep = runs.steps.find((s) => s.name === "Test");
    expect(testStep).toBeDefined();
    expect(String(testStep?.run)).toContain("cargo test --locked --offline");
    expect(String(testStep?.run)).not.toContain("pnpm test");

    const stepsTouchingPrivateKey = runs.steps.filter(
      (s) =>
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
