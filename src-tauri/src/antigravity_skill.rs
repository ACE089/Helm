use std::ffi::CString;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::commands::CommandError;
use crate::external_subagent::Harness;

const SKILL: &str = "antigravity-subagent";
const MARKER: &str = ".helm-skill.json";
const MAX_FILE_BYTES: u64 = 512 * 1024;
const BUNDLED: [(&str, &str); 3] = [
    (
        "SKILL.md",
        include_str!("../../skills/antigravity-subagent/SKILL.md"),
    ),
    (
        "scripts/agy-runner.mjs",
        include_str!("../../skills/antigravity-subagent/scripts/agy-runner.mjs"),
    ),
    (
        "references/models.md",
        include_str!("../../skills/antigravity-subagent/references/models.md"),
    ),
];
const DIRECTORIES: [&str; 2] = ["scripts", "references"];
static OPERATIONS: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum InstallState {
    Missing,
    Installed,
    UpdateAvailable,
    Conflict,
}

#[derive(Serialize)]
pub(crate) struct Status {
    state: InstallState,
    path: String,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Receipt {
    package: String,
    schema: u8,
    hashes: [String; BUNDLED.len()],
}

impl Receipt {
    fn current() -> Self {
        Self {
            package: SKILL.into(),
            schema: 1,
            hashes: BUNDLED.map(|(_, contents)| digest(contents.as_bytes())),
        }
    }
}

fn digest(bytes: &[u8]) -> String {
    BASE64_STANDARD.encode(Sha256::digest(bytes))
}

fn home() -> Result<PathBuf, CommandError> {
    dirs::home_dir().ok_or_else(|| CommandError::new("skill_path", "无法确定用户目录"))
}

fn destination(harness: Harness) -> Result<PathBuf, CommandError> {
    let root = match harness {
        Harness::Claude => {
            crate::resolve_claude_root(std::env::var_os("CLAUDE_CONFIG_DIR").as_deref(), &home()?)
                .map_err(|error| CommandError::new("skill_path", error))?
        }
        Harness::Codex => home()?.join(".agents"),
    };
    Ok(root.join("skills").join(SKILL))
}

fn safe_dir(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(metadata.is_dir()
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o022 == 0),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn try_create_safe_dir(path: &Path) -> io::Result<()> {
    if safe_dir(path)? {
        return Ok(());
    }
    match DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && safe_dir(path)? => Ok(()),
        Err(error) => Err(error),
    }
}

fn read_safe_file(path: &Path) -> io::Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.nlink() != 1
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o022 != 0
        || metadata.len() > MAX_FILE_BYTES
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsafe skill file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "oversized skill file",
        ));
    }
    Ok(bytes)
}

fn directory_contents(path: &Path, names: &[&str]) -> io::Result<bool> {
    if !safe_dir(path)? {
        return Ok(false);
    }
    let mut count = 0;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if !entry
            .file_name()
            .to_str()
            .is_some_and(|name| names.contains(&name))
        {
            return Ok(false);
        }
        count += 1;
    }
    Ok(count == names.len())
}

fn installation_receipt(path: &Path) -> Option<Receipt> {
    if !directory_contents(path, &["SKILL.md", "scripts", "references", MARKER]).ok()?
        || !directory_contents(&path.join("scripts"), &["agy-runner.mjs"]).ok()?
        || !directory_contents(&path.join("references"), &["models.md"]).ok()?
    {
        return None;
    }
    let receipt: Receipt =
        serde_json::from_slice(&read_safe_file(&path.join(MARKER)).ok()?).ok()?;
    if receipt.package != SKILL || receipt.schema != 1 {
        return None;
    }
    for ((file, _), recorded) in BUNDLED.iter().zip(&receipt.hashes) {
        if digest(&read_safe_file(&path.join(file)).ok()?) != *recorded {
            return None;
        }
    }
    Some(receipt)
}

fn parent_state(path: &Path) -> io::Result<InstallState> {
    let skills = path.parent().expect("skill parent");
    let root = skills.parent().expect("config root");
    for dir in [root, skills] {
        match fs::symlink_metadata(dir) {
            Ok(_) if safe_dir(dir)? && fs::canonicalize(dir)? == dir => (),
            Ok(_) => return Ok(InstallState::Conflict),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(InstallState::Missing)
            }
            Err(error) => return Err(error),
        }
    }
    Ok(match fs::symlink_metadata(path) {
        Ok(_) => match installation_receipt(path) {
            Some(receipt) if receipt == Receipt::current() => InstallState::Installed,
            Some(_) => InstallState::UpdateAvailable,
            None => InstallState::Conflict,
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => InstallState::Missing,
        Err(error) => return Err(error),
    })
}

fn create_new_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn stage_files(path: &Path) -> io::Result<()> {
    for directory in DIRECTORIES {
        try_create_safe_dir(&path.join(directory))?;
    }
    for (file, contents) in BUNDLED {
        create_new_file(&path.join(file), contents.as_bytes())?;
    }
    create_new_file(
        &path.join(MARKER),
        &serde_json::to_vec(&Receipt::current())?,
    )
}

// Relative to the same verified parent. Exclusive move prevents replacing a
// concurrently installed skill. Exchange preserves the old tree for validation.
fn atomic_move(from: &Path, to: &Path, exchange: bool) -> io::Result<()> {
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    #[cfg(target_os = "macos")]
    let result = unsafe {
        libc::renameatx_np(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            if exchange {
                libc::RENAME_SWAP
            } else {
                libc::RENAME_EXCL
            },
        )
    };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            if exchange {
                libc::RENAME_EXCHANGE
            } else {
                libc::RENAME_NOREPLACE
            },
        )
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let result = -1;
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn cleanup_staged(path: &Path) {
    for (file, _) in BUNDLED {
        let _ = fs::remove_file(path.join(file));
    }
    let _ = fs::remove_file(path.join(MARKER));
    for directory in DIRECTORIES {
        let _ = fs::remove_dir(path.join(directory));
    }
    let _ = fs::remove_dir(path);
}

fn install(path: &Path, state: InstallState) -> io::Result<()> {
    if matches!(state, InstallState::Installed | InstallState::Conflict) {
        return Ok(());
    }
    let skills = path.parent().expect("skill parent");
    let root = skills.parent().expect("config root");
    let ancestor = root.parent().expect("config ancestor");
    if fs::canonicalize(ancestor)? != ancestor {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unsafe skill directory",
        ));
    }
    try_create_safe_dir(root)?;
    try_create_safe_dir(skills)?;
    let stage = skills.join(format!(".helm-skill-{}", crate::history::new_uuid_v4()));
    DirBuilder::new().mode(0o700).create(&stage)?;
    let result = stage_files(&stage);
    if result.is_err() {
        cleanup_staged(&stage);
        return result;
    }
    let exchange = state == InstallState::UpdateAvailable;
    if let Err(error) = atomic_move(&stage, path, exchange) {
        cleanup_staged(&stage);
        return Err(error);
    }
    if exchange {
        if installation_receipt(&stage).is_none() {
            atomic_move(&stage, path, true)?;
        }
        cleanup_staged(&stage);
    }
    Ok(())
}

fn uninstall(path: &Path, state: InstallState) -> io::Result<()> {
    if !matches!(
        state,
        InstallState::Installed | InstallState::UpdateAvailable
    ) {
        return Ok(());
    }
    let stage = path.with_file_name(format!(".helm-skill-{}", crate::history::new_uuid_v4()));
    atomic_move(path, &stage, false)?;
    if installation_receipt(&stage).is_some() {
        cleanup_staged(&stage);
    } else {
        atomic_move(&stage, path, false)?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Operation {
    Status,
    Install,
    Uninstall,
}

async fn operate(harness: Harness, operation: Operation) -> Result<Status, CommandError> {
    let path = destination(harness)?;
    tokio::task::spawn_blocking(move || -> io::Result<Status> {
        let _serial = OPERATIONS.lock().unwrap();
        let state = parent_state(&path)?;
        match operation {
            Operation::Install => install(&path, state)?,
            Operation::Uninstall => uninstall(&path, state)?,
            Operation::Status => (),
        }
        let state = match operation {
            Operation::Status => state,
            _ => parent_state(&path)?,
        };
        Ok(Status {
            state,
            path: path.to_string_lossy().into_owned(),
        })
    })
    .await
    .map_err(|error| CommandError::new("skill_io", error.to_string()))?
    .map_err(|error| CommandError::new("skill_io", error.to_string()))
}

// Only an opt-in installation should add a reporting channel to new sessions.
pub(crate) async fn managed(harness: Harness) -> bool {
    matches!(
        operate(harness, Operation::Status)
            .await
            .map(|status| status.state),
        Ok(InstallState::Installed | InstallState::UpdateAvailable)
    )
}

#[tauri::command]
pub(crate) async fn antigravity_skill_status(harness: Harness) -> Result<Status, CommandError> {
    operate(harness, Operation::Status).await
}

#[tauri::command]
pub(crate) async fn antigravity_skill_install(harness: Harness) -> Result<Status, CommandError> {
    operate(harness, Operation::Install).await
}

#[tauri::command]
pub(crate) async fn antigravity_skill_uninstall(harness: Harness) -> Result<Status, CommandError> {
    operate(harness, Operation::Uninstall).await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let base = fs::canonicalize(std::env::temp_dir()).unwrap();
            let dir = base.join(format!("helm-skill-test-{}", crate::history::new_uuid_v4()));
            DirBuilder::new().mode(0o700).create(&dir).unwrap();
            Self(dir)
        }

        fn destination(&self) -> PathBuf {
            self.0.join(".agents").join("skills").join(SKILL)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn installs_updates_and_uninstalls_managed_skill() {
        let dir = TestDir::new();
        let path = dir.destination();
        assert_eq!(parent_state(&path).unwrap(), InstallState::Missing);
        install(&path, InstallState::Missing).unwrap();
        assert_eq!(parent_state(&path).unwrap(), InstallState::Installed);

        let old = b"previous release";
        let mut receipt = Receipt::current();
        receipt.hashes[0] = digest(old);
        fs::write(path.join(BUNDLED[0].0), old).unwrap();
        fs::write(path.join(MARKER), serde_json::to_vec(&receipt).unwrap()).unwrap();
        assert_eq!(parent_state(&path).unwrap(), InstallState::UpdateAvailable);
        install(&path, InstallState::UpdateAvailable).unwrap();
        assert_eq!(parent_state(&path).unwrap(), InstallState::Installed);
        assert_eq!(
            fs::read_to_string(path.join(BUNDLED[0].0)).unwrap(),
            BUNDLED[0].1
        );
        uninstall(&path, InstallState::Installed).unwrap();
        assert_eq!(parent_state(&path).unwrap(), InstallState::Missing);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 0);
    }

    #[test]
    fn keeps_user_edits_and_refuses_same_name_symlinks() {
        let dir = TestDir::new();
        let path = dir.destination();
        install(&path, InstallState::Missing).unwrap();
        let changed = path.join(BUNDLED[0].0);
        fs::write(&changed, "user edit").unwrap();
        assert_eq!(parent_state(&path).unwrap(), InstallState::Conflict);
        install(&path, InstallState::Conflict).unwrap();
        uninstall(&path, InstallState::Conflict).unwrap();
        assert_eq!(fs::read_to_string(changed).unwrap(), "user edit");

        let original = path.with_file_name("other-skill");
        fs::rename(&path, &original).unwrap();
        std::os::unix::fs::symlink(&original, &path).unwrap();
        assert_eq!(parent_state(&path).unwrap(), InstallState::Conflict);
        assert!(path.is_symlink());
        assert!(original.is_dir());
    }
}
