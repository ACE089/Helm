import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: tag, TAURI_SIGNING_PUBLIC_KEY: key } = process.env;
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? "")) {
  throw new Error("Expected a repository and a stable vX.Y.Z tag");
}
const version = tag.slice(1);
const releases = `https://github.com/${repo}/releases`;
const [command, dir] = process.argv.slice(2);

if (command === "config") {
  const pubkey = key?.trim();
  if (!pubkey || !Buffer.from(pubkey, "base64").toString().startsWith("untrusted comment:")) {
    throw new Error("Set TAURI_SIGNING_PUBLIC_KEY to the contents of the updater .pub file");
  }
  console.log(JSON.stringify({
    version,
    plugins: {
      updater: { pubkey, requireSignedVersion: true, endpoints: [`${releases}/latest/download/latest.json`] },
    },
  }));
} else if (command === "manifest" && dir) {
  const signature = readFileSync(join(dir, "Helm.app.tar.gz.sig"), "utf8").trim();
  if (!signature) throw new Error("Missing updater signature");
  const asset = { url: `${releases}/download/${tag}/Helm.app.tar.gz`, signature };
  writeFileSync(join(dir, "latest.json"), JSON.stringify({
    version,
    pub_date: new Date().toISOString(),
    platforms: { "darwin-aarch64": asset, "darwin-x86_64": asset },
  }, null, 2) + "\n");
} else {
  throw new Error("Use config or manifest <directory>");
}
