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

const MARKER: &str = ".helm-skill.json";
const MAX_FILE_BYTES: u64 = 512 * 1024;
static OPERATIONS: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) enum BuiltinSkillId {
    #[serde(rename = "antigravity-subagent")]
    AntigravitySubagent,
    #[serde(rename = "helm-automation")]
    HelmAutomation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SkillTargetHost {
    Claude,
    Codex,
    Antigravity,
    Kimi,
    Pi,
    Opencode,
}

impl From<Harness> for SkillTargetHost {
    fn from(harness: Harness) -> Self {
        match harness {
            Harness::Claude => Self::Claude,
            Harness::Codex => Self::Codex,
        }
    }
}

struct SkillPackage {
    slug: &'static str,
    directories: &'static [&'static str],
    bundled: &'static [(&'static str, &'static str)],
    hosts: &'static [SkillTargetHost],
}

const ANTIGRAVITY_SUBAGENT_PKG: SkillPackage = SkillPackage {
    slug: "antigravity-subagent",
    directories: &["scripts", "references"],
    bundled: &[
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
    ],
    hosts: &[SkillTargetHost::Claude, SkillTargetHost::Codex],
};

const HELM_AUTOMATION_PKG: SkillPackage = SkillPackage {
    slug: "helm-automation",
    directories: &["scripts"],
    bundled: &[
        (
            "SKILL.md",
            include_str!("../../skills/helm-automation/SKILL.md"),
        ),
        (
            "scripts/helm-automation.mjs",
            include_str!("../../skills/helm-automation/scripts/helm-automation.mjs"),
        ),
    ],
    hosts: &[
        SkillTargetHost::Claude,
        SkillTargetHost::Codex,
        SkillTargetHost::Antigravity,
        SkillTargetHost::Kimi,
        SkillTargetHost::Pi,
        SkillTargetHost::Opencode,
    ],
};

impl BuiltinSkillId {
    fn package(self) -> &'static SkillPackage {
        match self {
            Self::AntigravitySubagent => &ANTIGRAVITY_SUBAGENT_PKG,
            Self::HelmAutomation => &HELM_AUTOMATION_PKG,
        }
    }
}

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
    hashes: Vec<String>,
}

impl Receipt {
    fn current(pkg: &SkillPackage) -> Self {
        Self {
            package: pkg.slug.into(),
            schema: 1,
            hashes: pkg
                .bundled
                .iter()
                .map(|(_, contents)| digest(contents.as_bytes()))
                .collect(),
        }
    }
}

fn digest(bytes: &[u8]) -> String {
    BASE64_STANDARD.encode(Sha256::digest(bytes))
}

fn home() -> Result<PathBuf, CommandError> {
    dirs::home_dir().ok_or_else(|| CommandError::new("skill_path", "无法确定用户目录"))
}

struct SkillDestination {
    /// Verified existing base directory (such as user home or parent of an explicit config dir).
    verified_anchor: PathBuf,
    /// Ordered intermediate directories under `verified_anchor` leading up to the `skills` parent.
    managed_parents: Vec<PathBuf>,
    /// Final `<.../skills/<slug>>` directory.
    skill_dir: PathBuf,
}

fn abs_env_dir(var: &str) -> Option<PathBuf> {
    let val = std::env::var_os(var)?;
    if val.is_empty() {
        return None;
    }
    let path = PathBuf::from(val);
    path.is_absolute().then_some(path)
}

fn destination_for_root(home_dir: &Path, root: PathBuf, slug: &str) -> Result<SkillDestination, CommandError> {
    let skills = root.join("skills");
    let skill_dir = skills.join(slug);
    if let Ok(rel) = skills.strip_prefix(home_dir) {
        let mut cur = home_dir.to_path_buf();
        let mut managed_parents = Vec::new();
        for comp in rel.components() {
            cur.push(comp);
            managed_parents.push(cur.clone());
        }
        Ok(SkillDestination {
            verified_anchor: home_dir.to_path_buf(),
            managed_parents,
            skill_dir,
        })
    } else {
        let anchor = root
            .parent()
            .ok_or_else(|| CommandError::new("skill_path", "无法确定用户目录"))?
            .to_path_buf();
        Ok(SkillDestination {
            verified_anchor: anchor,
            managed_parents: vec![root, skills],
            skill_dir,
        })
    }
}

fn destination(skill: BuiltinSkillId, host: SkillTargetHost) -> Result<SkillDestination, CommandError> {
    let pkg = skill.package();
    if !pkg.hosts.contains(&host) {
        return Err(CommandError::new("skill_host", "该技能不支持安装到所选环境"));
    }
    let home_dir = home()?;
    let root = match host {
        SkillTargetHost::Claude => {
            crate::resolve_claude_root(std::env::var_os("CLAUDE_CONFIG_DIR").as_deref(), &home_dir)
                .map_err(|error| CommandError::new("skill_path", error))?
        }
        SkillTargetHost::Codex => home_dir.join(".agents"),
        SkillTargetHost::Antigravity => home_dir.join(".gemini").join("config"),
        SkillTargetHost::Kimi => {
            abs_env_dir("KIMI_CODE_HOME").unwrap_or_else(|| home_dir.join(".kimi-code"))
        }
        SkillTargetHost::Pi => {
            abs_env_dir("PI_CODING_AGENT_DIR").unwrap_or_else(|| home_dir.join(".pi").join("agent"))
        }
        SkillTargetHost::Opencode => {
            if let Some(dir) = abs_env_dir("OPENCODE_CONFIG_DIR") {
                dir
            } else {
                let xdg = abs_env_dir("XDG_CONFIG_HOME").unwrap_or_else(|| home_dir.join(".config"));
                xdg.join("opencode")
            }
        }
    };
    destination_for_root(&home_dir, root, pkg.slug)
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

fn installation_receipt(pkg: &SkillPackage, path: &Path) -> Option<Receipt> {
    let mut top_names: Vec<&str> = vec!["SKILL.md", MARKER];
    top_names.extend_from_slice(pkg.directories);
    if !directory_contents(path, &top_names).ok()? {
        return None;
    }
    for dir in pkg.directories {
        let prefix = format!("{dir}/");
        let expected: Vec<&str> = pkg
            .bundled
            .iter()
            .filter_map(|(rel, _)| rel.strip_prefix(&prefix))
            .filter(|rest| !rest.contains('/'))
            .collect();
        if !directory_contents(&path.join(dir), &expected).ok()? {
            return None;
        }
    }
    let receipt: Receipt =
        serde_json::from_slice(&read_safe_file(&path.join(MARKER)).ok()?).ok()?;
    if receipt.package != pkg.slug || receipt.schema != 1 || receipt.hashes.len() != pkg.bundled.len() {
        return None;
    }
    for ((file, _), recorded) in pkg.bundled.iter().zip(&receipt.hashes) {
        if digest(&read_safe_file(&path.join(file)).ok()?) != *recorded {
            return None;
        }
    }
    Some(receipt)
}

fn parent_state(pkg: &SkillPackage, dest: &SkillDestination) -> io::Result<InstallState> {
    for dir in &dest.managed_parents {
        match fs::symlink_metadata(dir) {
            Ok(_) if safe_dir(dir)? && fs::canonicalize(dir)? == *dir => (),
            Ok(_) => return Ok(InstallState::Conflict),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(InstallState::Missing)
            }
            Err(error) => return Err(error),
        }
    }
    Ok(match fs::symlink_metadata(&dest.skill_dir) {
        Ok(_) => match installation_receipt(pkg, &dest.skill_dir) {
            Some(receipt) if receipt == Receipt::current(pkg) => InstallState::Installed,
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

fn stage_files(pkg: &SkillPackage, path: &Path) -> io::Result<()> {
    for directory in pkg.directories {
        try_create_safe_dir(&path.join(directory))?;
    }
    for (file, contents) in pkg.bundled {
        create_new_file(&path.join(file), contents.as_bytes())?;
    }
    create_new_file(
        &path.join(MARKER),
        &serde_json::to_vec(&Receipt::current(pkg))?,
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

fn cleanup_staged(pkg: &SkillPackage, path: &Path) {
    for (file, _) in pkg.bundled {
        let _ = fs::remove_file(path.join(file));
    }
    let _ = fs::remove_file(path.join(MARKER));
    for directory in pkg.directories {
        let _ = fs::remove_dir(path.join(directory));
    }
    let _ = fs::remove_dir(path);
}

fn install(pkg: &SkillPackage, dest: &SkillDestination, state: InstallState) -> io::Result<()> {
    if matches!(state, InstallState::Installed | InstallState::Conflict) {
        return Ok(());
    }
    if fs::canonicalize(&dest.verified_anchor)? != dest.verified_anchor {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unsafe skill directory",
        ));
    }
    for dir in &dest.managed_parents {
        try_create_safe_dir(dir)?;
        if fs::canonicalize(dir)? != *dir {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unsafe skill directory",
            ));
        }
    }
    let skills = dest.skill_dir.parent().expect("skill parent");
    let stage = skills.join(format!(".helm-skill-{}", crate::history::new_uuid_v4()));
    DirBuilder::new().mode(0o700).create(&stage)?;
    let result = stage_files(pkg, &stage);
    if result.is_err() {
        cleanup_staged(pkg, &stage);
        return result;
    }
    let exchange = state == InstallState::UpdateAvailable;
    if let Err(error) = atomic_move(&stage, &dest.skill_dir, exchange) {
        cleanup_staged(pkg, &stage);
        return Err(error);
    }
    if exchange {
        if installation_receipt(pkg, &stage).is_none() {
            atomic_move(&stage, &dest.skill_dir, true)?;
        }
        cleanup_staged(pkg, &stage);
    }
    Ok(())
}

fn uninstall(pkg: &SkillPackage, dest: &SkillDestination, state: InstallState) -> io::Result<()> {
    if !matches!(
        state,
        InstallState::Installed | InstallState::UpdateAvailable
    ) {
        return Ok(());
    }
    let stage = dest
        .skill_dir
        .with_file_name(format!(".helm-skill-{}", crate::history::new_uuid_v4()));
    atomic_move(&dest.skill_dir, &stage, false)?;
    if installation_receipt(pkg, &stage).is_some() {
        cleanup_staged(pkg, &stage);
    } else {
        atomic_move(&stage, &dest.skill_dir, false)?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Operation {
    Status,
    Install,
    Uninstall,
}

async fn operate(
    skill: BuiltinSkillId,
    host: SkillTargetHost,
    operation: Operation,
) -> Result<Status, CommandError> {
    let pkg = skill.package();
    let dest = destination(skill, host)?;
    tokio::task::spawn_blocking(move || -> io::Result<Status> {
        let _serial = OPERATIONS.lock().unwrap();
        let state = parent_state(pkg, &dest)?;
        match operation {
            Operation::Install => install(pkg, &dest, state)?,
            Operation::Uninstall => uninstall(pkg, &dest, state)?,
            Operation::Status => (),
        }
        let state = match operation {
            Operation::Status => state,
            _ => parent_state(pkg, &dest)?,
        };
        Ok(Status {
            state,
            path: dest.skill_dir.to_string_lossy().into_owned(),
        })
    })
    .await
    .map_err(|error| CommandError::new("skill_io", error.to_string()))?
    .map_err(|error| CommandError::new("skill_io", error.to_string()))
}

// Only an opt-in installation should add a reporting channel to new sessions.
pub(crate) async fn managed(harness: Harness) -> bool {
    matches!(
        operate(
            BuiltinSkillId::AntigravitySubagent,
            harness.into(),
            Operation::Status
        )
        .await
        .map(|status| status.state),
        Ok(InstallState::Installed | InstallState::UpdateAvailable)
    )
}

#[tauri::command]
pub(crate) async fn antigravity_skill_status(harness: Harness) -> Result<Status, CommandError> {
    operate(
        BuiltinSkillId::AntigravitySubagent,
        harness.into(),
        Operation::Status,
    )
    .await
}

#[tauri::command]
pub(crate) async fn antigravity_skill_install(harness: Harness) -> Result<Status, CommandError> {
    operate(
        BuiltinSkillId::AntigravitySubagent,
        harness.into(),
        Operation::Install,
    )
    .await
}

#[tauri::command]
pub(crate) async fn antigravity_skill_uninstall(harness: Harness) -> Result<Status, CommandError> {
    operate(
        BuiltinSkillId::AntigravitySubagent,
        harness.into(),
        Operation::Uninstall,
    )
    .await
}

#[tauri::command]
pub(crate) async fn builtin_skill_status(
    skill: BuiltinSkillId,
    host: SkillTargetHost,
) -> Result<Status, CommandError> {
    operate(skill, host, Operation::Status).await
}

#[tauri::command]
pub(crate) async fn builtin_skill_install(
    skill: BuiltinSkillId,
    host: SkillTargetHost,
) -> Result<Status, CommandError> {
    operate(skill, host, Operation::Install).await
}

#[tauri::command]
pub(crate) async fn builtin_skill_uninstall(
    skill: BuiltinSkillId,
    host: SkillTargetHost,
) -> Result<Status, CommandError> {
    operate(skill, host, Operation::Uninstall).await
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

        fn destination(&self, pkg: &SkillPackage, nested_root: PathBuf) -> SkillDestination {
            destination_for_root(&self.0, nested_root, pkg.slug).unwrap()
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
        let pkg = BuiltinSkillId::AntigravitySubagent.package();
        let dest = dir.destination(pkg, dir.0.join(".agents"));
        assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Missing);
        install(pkg, &dest, InstallState::Missing).unwrap();
        assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Installed);

        let old = b"previous release";
        let mut receipt = Receipt::current(pkg);
        receipt.hashes[0] = digest(old);
        fs::write(dest.skill_dir.join(pkg.bundled[0].0), old).unwrap();
        fs::write(
            dest.skill_dir.join(MARKER),
            serde_json::to_vec(&receipt).unwrap(),
        )
        .unwrap();
        assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::UpdateAvailable);
        install(pkg, &dest, InstallState::UpdateAvailable).unwrap();
        assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Installed);
        assert_eq!(
            fs::read_to_string(dest.skill_dir.join(pkg.bundled[0].0)).unwrap(),
            pkg.bundled[0].1
        );
        uninstall(pkg, &dest, InstallState::Installed).unwrap();
        assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Missing);
        assert_eq!(
            fs::read_dir(dest.skill_dir.parent().unwrap())
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn installs_multi_level_nested_automation_skill_directories() {
        let dir = TestDir::new();
        let pkg = BuiltinSkillId::HelmAutomation.package();
        for root in [
            dir.0.join(".claude"),
            dir.0.join(".agents"),
            dir.0.join(".gemini").join("config"),
            dir.0.join(".kimi-code"),
            dir.0.join(".pi").join("agent"),
            dir.0.join(".config").join("opencode"),
        ] {
            let dest = dir.destination(pkg, root);
            assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Missing);
            install(pkg, &dest, InstallState::Missing).unwrap();
            assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Installed);
            assert!(dest.skill_dir.join("SKILL.md").is_file());
            assert!(dest.skill_dir.join("scripts/helm-automation.mjs").is_file());
            uninstall(pkg, &dest, InstallState::Installed).unwrap();
            assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Missing);
        }
    }

    #[test]
    fn keeps_user_edits_and_refuses_same_name_symlinks() {
        let dir = TestDir::new();
        let pkg = BuiltinSkillId::AntigravitySubagent.package();
        let dest = dir.destination(pkg, dir.0.join(".agents"));
        install(pkg, &dest, InstallState::Missing).unwrap();
        let changed = dest.skill_dir.join(pkg.bundled[0].0);
        fs::write(&changed, "user edit").unwrap();
        assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Conflict);
        install(pkg, &dest, InstallState::Conflict).unwrap();
        uninstall(pkg, &dest, InstallState::Conflict).unwrap();
        assert_eq!(fs::read_to_string(changed).unwrap(), "user edit");

        let original = dest.skill_dir.with_file_name("other-skill");
        fs::rename(&dest.skill_dir, &original).unwrap();
        std::os::unix::fs::symlink(&original, &dest.skill_dir).unwrap();
        assert_eq!(parent_state(pkg, &dest).unwrap(), InstallState::Conflict);
        assert!(dest.skill_dir.is_symlink());
        assert!(original.is_dir());
    }
}
