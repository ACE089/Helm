use std::fs;
use std::io::Read;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};

use crate::atomic_file::write_file_atomic;

pub(crate) const DIRECTORY: &str = ".memory";
const PROJECTS: &str = "projects";
const FIXED: [&str; 2] = ["USER.md", "MEMORY.md"];
const WRITE_LIMIT: usize = 16 * 1024;
const READ_LIMIT: u64 = 64 * 1024;
const MAX_PROJECTS: usize = 200;

static LOCK: Mutex<()> = Mutex::new(());

fn err(error: std::io::Error) -> String {
    error.to_string()
}

fn safe_stem(stem: &str) -> bool {
    !stem.is_empty()
        && stem.chars().count() <= 64
        && stem.len() <= 240
        && !stem.starts_with('.')
        && !stem.contains("..")
        && stem
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn relative(file: &str) -> Result<PathBuf, String> {
    if FIXED.contains(&file) {
        return Ok(PathBuf::from(file));
    }
    let stem = file
        .strip_prefix("projects/")
        .and_then(|name| name.strip_suffix(".md"))
        .filter(|stem| safe_stem(stem))
        .ok_or("不支持的记忆文件")?;
    Ok(Path::new(PROJECTS).join(format!("{stem}.md")))
}

fn owned_directory(path: &Path) -> Result<bool, String> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } => Ok(true),
        Ok(_) => Err(format!("记忆目录不安全：{}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(err(error)),
    }
}

fn regular(path: &Path, meta: &fs::Metadata) -> Result<(), String> {
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != unsafe { libc::geteuid() } {
        return Err(format!("记忆文件不安全：{}", path.display()));
    }
    Ok(())
}

fn read_file(path: &Path) -> Result<String, String> {
    let mut file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(error) => return Err(format!("无法读取记忆：{error}")),
    };
    let meta = file.metadata().map_err(err)?;
    regular(path, &meta)?;
    if meta.len() > READ_LIMIT {
        return Err("记忆文件过大，请直接整理该文件".into());
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(err)?;
    String::from_utf8(bytes).map_err(|_| "记忆文件不是 UTF-8 文本".into())
}

fn project_files(directory: &Path) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for entry in fs::read_dir(directory).map_err(err)? {
        let entry = entry.map_err(err)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Err("记忆目录含有非法文件名".into());
        };
        let stem = name.strip_suffix(".md").filter(|stem| safe_stem(stem));
        let meta = entry.path().symlink_metadata().map_err(err)?;
        if name == ".DS_Store" && meta.is_file() {
            continue;
        }
        if stem.is_none() {
            return Err(format!("记忆目录含有非记忆文件：{name}"));
        }
        regular(&entry.path(), &meta)?;
        names.push(format!("{PROJECTS}/{name}"));
    }
    names.sort();
    names.truncate(MAX_PROJECTS);
    Ok(names)
}

fn list(memory: &Path) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    if !owned_directory(memory)? {
        return Ok(files);
    }
    for name in FIXED {
        if let Ok(meta) = memory.join(name).symlink_metadata() {
            regular(&memory.join(name), &meta)?;
            files.push(name.to_owned());
        }
    }
    let projects = memory.join(PROJECTS);
    if owned_directory(&projects)? {
        files.extend(project_files(&projects)?);
    }
    Ok(files)
}

// Called while validating a Router workspace. Only the known tree may exist.
pub(super) fn validate_tree(memory: &Path) -> Result<(), String> {
    if !owned_directory(memory)? {
        return Ok(());
    }
    for entry in fs::read_dir(memory).map_err(err)? {
        let entry = entry.map_err(err)?;
        let name = entry.file_name();
        let name = name.to_str().ok_or("记忆目录含有非法文件名")?;
        let meta = entry.path().symlink_metadata().map_err(err)?;
        if name == ".DS_Store" && meta.is_file() {
            continue;
        }
        if name == PROJECTS {
            if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
                return Err("记忆目录不安全：projects".into());
            }
            project_files(&entry.path())?;
        } else if FIXED.contains(&name) {
            regular(&entry.path(), &meta)?;
        } else {
            return Err(format!("目录含有非 Helm 管理的文件：{DIRECTORY}/{name}"));
        }
    }
    Ok(())
}

fn create_directory(path: &Path) -> Result<(), String> {
    if owned_directory(path)? {
        return Ok(());
    }
    fs::DirBuilder::new()
        .mode(0o700)
        .create(path)
        .map_err(|e| format!("无法创建记忆目录：{e}"))
}

fn token_like(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    let body = |prefix: &str, min: usize| {
        lower.strip_prefix(prefix).is_some_and(|rest| {
            rest.len() >= min && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    };
    body("sk-", 12)
        || body("ghp_", 12)
        || body("gho_", 12)
        || body("ghu_", 12)
        || body("ghs_", 12)
        || body("ghr_", 12)
        || body("github_pat_", 12)
        || body("xoxb-", 8)
        || body("xoxp-", 8)
        || body("xoxa-", 8)
        || (word.len() == 20 && word.starts_with("AKIA") && word.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
        || (word.starts_with("eyJ") && word.len() > 30 && word.matches('.').count() == 2)
}

pub(crate) fn contains_secret(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("-----begin") && lower.contains("private key") {
        return true;
    }
    let words = text.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')));
    if words.into_iter().any(token_like) {
        return true;
    }
    if let Some(at) = lower.find("bearer ") {
        let value = lower[at + 7..].split_whitespace().next().unwrap_or("");
        if value.len() >= 8 {
            return true;
        }
    }
    const KEYS: [&str; 13] = [
        "password", "passwd", "secret", "token", "api_key", "api-key", "apikey", "access_key",
        "private_key", "credential", "密码", "密钥", "口令",
    ];
    for key in KEYS {
        let mut from = 0;
        while let Some(found) = lower[from..].find(key) {
            let rest = lower[from + found + key.len()..]
                .trim_start_matches(|c: char| c.is_alphanumeric() && c.is_ascii() || matches!(c, '_' | '-'))
                .trim_start();
            let rest = rest.strip_prefix(['"', '\'']).unwrap_or(rest).trim_start();
            if let Some(value) = rest.strip_prefix([':', '=', '：']) {
                let value = value.trim_start().trim_start_matches(['"', '\'']);
                if value.chars().next().is_some_and(|c| !c.is_whitespace()) {
                    return true;
                }
            }
            from += found + key.len();
        }
    }
    false
}

pub(crate) fn run(
    root: &Path,
    file: Option<&str>,
    text: Option<&str>,
    expected: Option<&str>,
) -> Result<Value, String> {
    let _lock = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let memory = root.join(DIRECTORY);
    let Some(file) = file else {
        if text.is_some() || expected.is_some() {
            return Err("请指定记忆文件".into());
        }
        return Ok(json!({"files": list(&memory)?, "text": ""}));
    };
    let relative = relative(file)?;
    let path = memory.join(&relative);
    if owned_directory(&memory)? && relative.starts_with(PROJECTS) {
        owned_directory(&memory.join(PROJECTS))?;
    }
    let current = read_file(&path)?;
    let Some(text) = text else {
        return Ok(json!({"files": list(&memory)?, "text": current, "sensitive": contains_secret(&current)}));
    };
    if current != expected.unwrap_or("") {
        return Err("记忆文件已在磁盘上更改，请重新载入后再保存".into());
    }
    if text.len() > WRITE_LIMIT {
        return Err("记忆内容过长，请精简后再保存".into());
    }
    if text.contains('\0') {
        return Err("记忆内容含有非法字符".into());
    }
    if contains_secret(text) {
        return Err("记忆中不能保存密钥、令牌或密码".into());
    }
    if text.trim().is_empty() {
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(err(error)),
        }
        return Ok(json!({"files": list(&memory)?, "text": ""}));
    }
    create_directory(&memory)?;
    if relative.starts_with(PROJECTS) {
        create_directory(&memory.join(PROJECTS))?;
    }
    write_file_atomic(&path, text.as_bytes(), Some(0o600)).map_err(|e| format!("无法保存记忆：{e}"))?;
    Ok(json!({"files": list(&memory)?, "text": text}))
}
