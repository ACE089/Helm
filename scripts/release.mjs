import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: tag, TAURI_SIGNING_PUBLIC_KEY: key } = process.env;
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? "")) {
  throw new Error("Expected a repository and a stable vX.Y.Z tag");
}
const version = tag.slice(1);
const releases = `https://github.com/${repo}/releases`;
const [command, dir] = process.argv.slice(2);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function decodePublicKey(encoded) {
  const pubkey = encoded?.trim();
  if (!pubkey) {
    throw new Error("Set TAURI_SIGNING_PUBLIC_KEY to the contents of the updater .pub file");
  }
  const text = Buffer.from(pubkey, "base64").toString("utf8");
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length !== 2 || !lines[0].startsWith("untrusted comment:")) {
    throw new Error("Set TAURI_SIGNING_PUBLIC_KEY to the contents of the updater .pub file");
  }
  const raw = Buffer.from(lines[1].trim(), "base64");
  if (raw.length !== 42 || raw.subarray(0, 2).toString("ascii") !== "Ed") {
    throw new Error("Invalid minisign Ed25519 public key");
  }
  return {
    pubkey,
    keyId: raw.subarray(2, 10),
    keyObject: createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw.subarray(10, 42)]),
      format: "der",
      type: "spki",
    }),
  };
}

function verifyUpdaterSignature(archive, encodedPubkey, encodedSig, expectedVersion) {
  const { keyId: pubKeyId, keyObject } = decodePublicKey(encodedPubkey);
  const sigText = Buffer.from(encodedSig.trim(), "base64").toString("utf8");
  const lines = sigText.trimEnd().split(/\r?\n/);
  if (
    lines.length !== 4 ||
    !lines[0].startsWith("untrusted comment:") ||
    !lines[2].startsWith("trusted comment: ")
  ) {
    throw new Error("Malformed minisign signature");
  }
  const sigData = Buffer.from(lines[1].trim(), "base64");
  if (sigData.length !== 74) {
    throw new Error("Invalid minisign signature payload length");
  }
  const alg = sigData.subarray(0, 2).toString("ascii");
  if (alg !== "ED") {
    throw new Error(`Unsupported minisign signature algorithm: ${alg}`);
  }
  const sigKeyId = sigData.subarray(2, 10);
  if (!sigKeyId.equals(pubKeyId)) {
    throw new Error("Minisign signature key ID does not match TAURI_SIGNING_PUBLIC_KEY");
  }
  const signature = sigData.subarray(10, 74);
  const trustedComment = lines[2].slice("trusted comment: ".length);
  const globalSig = Buffer.from(lines[3].trim(), "base64");
  if (globalSig.length !== 64) {
    throw new Error("Invalid minisign global signature length");
  }
  const digest = createHash("blake2b512").update(archive).digest();
  if (!cryptoVerify(null, digest, keyObject, signature)) {
    throw new Error("Minisign archive signature verification failed");
  }
  const globalPayload = Buffer.concat([signature, Buffer.from(trustedComment, "utf8")]);
  if (!cryptoVerify(null, globalPayload, keyObject, globalSig)) {
    throw new Error("Minisign trusted comment signature verification failed");
  }
  const signedVersion = `version:${expectedVersion}`;
  if (!trustedComment.split("\t").includes(signedVersion)) {
    throw new Error(`Missing signed version field ${signedVersion} in trusted comment`);
  }
}

if (command === "config") {
  const { pubkey } = decodePublicKey(key);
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
} else if (command === "verify" && dir) {
  const manifest = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
  if (manifest.version !== version) {
    throw new Error(`Manifest version ${manifest.version} does not match tag ${tag}`);
  }
  const armAsset = manifest.platforms?.["darwin-aarch64"];
  const x64Asset = manifest.platforms?.["darwin-x86_64"];
  const expectedUrl = `${releases}/download/${tag}/Helm.app.tar.gz`;
  if (!armAsset || !x64Asset || armAsset.url !== expectedUrl || x64Asset.url !== expectedUrl || armAsset.signature !== x64Asset.signature) {
    throw new Error("Manifest platform entries are missing or mismatched");
  }
  const sigFile = readFileSync(join(dir, "Helm.app.tar.gz.sig"), "utf8").trim();
  if (armAsset.signature !== sigFile) {
    throw new Error("Manifest signature does not match Helm.app.tar.gz.sig");
  }
  const archive = readFileSync(join(dir, "Helm.app.tar.gz"));
  verifyUpdaterSignature(archive, key, sigFile, version);
} else {
  throw new Error("Use config, manifest <directory>, or verify <directory>");
}
