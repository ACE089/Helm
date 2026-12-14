fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/task_notifications.m");
        cc::Build::new()
            .file("src/task_notifications.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("task_notifications");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
    tauri_build::build()
}
