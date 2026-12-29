use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rustc-check-cfg=cfg(helm_apple_translation)");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/task_notifications.m");
        println!("cargo:rerun-if-changed=src/macos_proxy.m");
        println!("cargo:rerun-if-changed=src/macos_power.m");
        cc::Build::new()
            .file("src/task_notifications.m")
            .file("src/macos_proxy.m")
            .file("src/macos_power.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("task_notifications");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=CFNetwork");
        build_apple_translation();
    }
    tauri_build::build()
}

fn macos_sdk_value(options: &[&str]) -> String {
    let output = Command::new("xcrun")
        .args(["--sdk", "macosx"])
        .args(options)
        .output()
        .expect("query macOS SDK");
    assert!(output.status.success(), "could not query macOS SDK");
    String::from_utf8(output.stdout)
        .expect("macOS SDK query must return UTF-8")
        .trim()
        .to_owned()
}

fn build_apple_translation() {
    println!("cargo:rerun-if-changed=src/translation/apple.swift");
    println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
    println!("cargo:rerun-if-env-changed=SDKROOT");
    let version = macos_sdk_value(&["--show-sdk-version"]);
    let major = version
        .split('.')
        .next()
        .and_then(|major| major.parse::<u32>().ok());
    if major.unwrap_or_default() < 15 {
        return;
    }

    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => return,
    };
    let sdk = PathBuf::from(macos_sdk_value(&["--show-sdk-path"]));
    let swiftc = PathBuf::from(macos_sdk_value(&["--find", "swiftc"]));
    let swift_libs = swiftc
        .parent()
        .and_then(std::path::Path::parent)
        .expect("Swift toolchain directory")
        .join("lib/swift/macosx");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("Cargo output directory"));
    let object = out.join("apple_translation.o");
    let mut swift = Command::new("xcrun");
    swift
        .args(["--sdk", "macosx", "swiftc", "-target"])
        .arg(format!("{arch}-apple-macosx13.0"))
        .arg("-sdk")
        .arg(&sdk)
        .arg("-module-cache-path")
        .arg(out.join("swift-module-cache"));
    if major.unwrap_or_default() >= 26 {
        swift.args(["-D", "HELM_MACOS_26_SDK"]);
    }
    let status = swift
        .args([
            "-module-name",
            "HelmAppleTranslation",
            "-O",
            "-parse-as-library",
            "-emit-object",
            "-o",
        ])
        .arg(&object)
        .arg("src/translation/apple.swift")
        .status()
        .expect("run Swift compiler");
    assert!(
        status.success(),
        "could not compile Apple translation bridge"
    );
    cc::Build::new().object(object).compile("apple_translation");
    println!(
        "cargo:rustc-link-search=native={}",
        sdk.join("usr/lib/swift").display()
    );
    println!("cargo:rustc-link-search=native={}", swift_libs.display());
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,Translation");
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,_Translation_SwiftUI");
    println!("cargo:rustc-cfg=helm_apple_translation");
}
