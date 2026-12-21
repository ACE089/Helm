use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, fs, path::PathBuf};

#[test]
#[ignore = "Requires a packaged release and the public updater key"]
fn verify_release_signature() {
    let root = PathBuf::from(env::var_os("RELEASE_DIR").unwrap());
    let decode = |text: &str| String::from_utf8(STANDARD.decode(text.trim()).unwrap()).unwrap();
    let key = PublicKey::decode(&decode(&env::var("TAURI_SIGNING_PUBLIC_KEY").unwrap())).unwrap();
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("latest.json")).unwrap()).unwrap();
    let version = manifest["version"].as_str().unwrap();
    assert_eq!(format!("v{version}"), env::var("GITHUB_REF_NAME").unwrap());
    let asset = &manifest["platforms"]["darwin-aarch64"];
    assert_eq!(asset, &manifest["platforms"]["darwin-x86_64"]);
    let signature = Signature::decode(&decode(asset["signature"].as_str().unwrap())).unwrap();
    let archive = fs::read(root.join("Helm.app.tar.gz")).unwrap();
    key.verify(&archive, &signature, false).unwrap();
    let signed_version = format!("version:{version}");
    assert!(signature
        .trusted_comment()
        .split('\t')
        .any(|field| field == signed_version));
}
