//! Reads the log file Claude Code keeps for a background command.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::{json, Value};

const MAX_BYTES: u64 = 256 * 1024;

/// The path comes from chat text, so only a regular `…/claude-*/…/tasks/<task id>.output` is accepted.
pub fn read(path: &Path, task_id: &str) -> Result<Value, String> {
    let unavailable = || "输出文件已不可用".to_string();
    let path = path.canonicalize().map_err(|_| unavailable())?;
    let named = !task_id.is_empty()
        && path.file_name().and_then(|name| name.to_str()) == Some(&format!("{task_id}.output"));
    let in_tasks = path.parent().and_then(Path::file_name).is_some_and(|name| name == "tasks");
    let in_claude = path.components().any(|part| {
        part.as_os_str().to_str().is_some_and(|name| name.starts_with("claude-"))
    });
    if !(named && in_tasks && in_claude && path.is_file()) {
        return Err(unavailable());
    }
    let mut file = std::fs::File::open(&path).map_err(|_| unavailable())?;
    let size = file.metadata().map_err(|_| unavailable())?.len();
    let truncated = size > MAX_BYTES;
    if truncated {
        file.seek(SeekFrom::End(-(MAX_BYTES as i64))).map_err(|_| unavailable())?;
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES).read_to_end(&mut bytes).map_err(|_| unavailable())?;
    let text = String::from_utf8_lossy(&bytes);
    // A cut usually lands inside a line; start at the next full one.
    let output = match text.split_once('\n') {
        Some((_, rest)) if truncated => rest,
        _ => &text,
    };
    Ok(json!({ "output": output, "truncated": truncated }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_the_tasks_own_log() {
        let root = std::env::temp_dir().join(format!("claude-task-output-{}", std::process::id()));
        let tasks = root.join("tasks");
        std::fs::create_dir_all(&tasks).unwrap();
        let log = tasks.join("b1.output");
        std::fs::write(&log, "one\ntwo\n").unwrap();
        assert_eq!(read(&log, "b1").unwrap(), json!({"output":"one\ntwo\n","truncated":false}));
        assert!(read(&log, "b2").is_err());
        assert!(read(&root.join("b1.output"), "b1").is_err());

        let secret = root.join("secret");
        std::fs::write(&secret, "x").unwrap();
        let link = tasks.join("b3.output");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        assert!(read(&link, "b3").is_err(), "a link must not lead elsewhere");

        std::fs::write(&log, "line\n".repeat(100_000)).unwrap();
        let long = read(&log, "b1").unwrap();
        assert_eq!(long["truncated"], true);
        assert!(long["output"].as_str().unwrap().starts_with("line\n"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
