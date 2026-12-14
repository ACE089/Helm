//! List only the immediate children of a literal shell path. Unlike the file
//! browser, a terminal can navigate above its starting workspace with cd ../.
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::State;

use crate::terminal::Terminals;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathEntry {
    name: String,
    is_dir: bool,
}

fn directory_path(cwd: &Path, directory: &str) -> Option<PathBuf> {
    if let Some(rest) = directory.strip_prefix("~/") {
        return Some(dirs::home_dir()?.join(rest.trim_start_matches('/')));
    }
    Some(cwd.join(directory))
}

fn list_entries(dir: &Path, prefix: &str, directories_only: bool) -> Vec<PathEntry> {
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let lower = prefix.to_lowercase();
    let mut matches = Vec::new();
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        if (name.starts_with('.') && !prefix.starts_with('.'))
            || name.chars().any(char::is_control)
            || !name.to_lowercase().starts_with(&lower)
        {
            continue;
        }
        let Ok(mut kind) = entry.file_type() else { continue };
        if kind.is_symlink() {
            let Ok(target) = entry.path().metadata() else { continue };
            kind = target.file_type();
        }
        if kind.is_dir() || (!directories_only && kind.is_file()) {
            matches.push(PathEntry { name, is_dir: kind.is_dir() });
        }
    }
    matches.sort_by_cached_key(|item| (
        item.name != prefix,
        !item.is_dir,
        !item.name.starts_with(prefix),
        item.name.to_lowercase(),
    ));
    matches.truncate(100);
    matches
}

#[tauri::command]
pub async fn terminal_path_entries(
    state: State<'_, Terminals>,
    id: u32,
    directory: String,
    prefix: String,
    directories_only: bool,
) -> Result<Vec<PathEntry>, String> {
    let Some(dir) = state.shell_cwd(id).and_then(|cwd| directory_path(&cwd, &directory)) else {
        return Ok(vec![]);
    };
    tokio::task::spawn_blocking(move || list_entries(&dir, &prefix, directories_only))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::TempDir;
    use std::fs;
    use std::os::unix::fs::symlink;

    #[test]
    fn resolves_parent_absolute_home_and_nested_paths() {
        let root = TempDir::new("terminal-paths");
        let cwd = root.path.join("console");
        fs::create_dir(&cwd).unwrap();
        fs::create_dir_all(root.path.join("new data/中文")).unwrap();
        fs::write(root.path.join("notes.txt"), "").unwrap();
        let parent = directory_path(&cwd, "../").unwrap();
        let dirs = list_entries(&parent, "n", true);
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0].name, "new data");
        let nested = directory_path(&cwd, "../new data/").unwrap();
        assert_eq!(list_entries(&nested, "中", true)[0].name, "中文");
        assert_eq!(directory_path(&cwd, "/private/tmp").unwrap(), Path::new("/private/tmp"));
        assert_eq!(directory_path(&cwd, "~/").unwrap(), dirs::home_dir().unwrap());
        assert_eq!(list_entries(&parent, "N", false)[1].name, "notes.txt");
    }

    #[test]
    fn skips_invalid_paths_hidden_names_and_control_characters() {
        let root = TempDir::new("terminal-names");
        let dir = &root.path;
        fs::create_dir(dir.join(".hidden")).unwrap();
        fs::create_dir(dir.join("unsafe\nname")).unwrap();
        symlink(dir.join(".hidden"), dir.join("link")).unwrap();
        symlink(dir.join("missing"), dir.join("broken")).unwrap();
        assert!(list_entries(&dir.join("missing"), "", false).is_empty());
        assert_eq!(list_entries(dir, ".h", true)[0].name, ".hidden");
        let entries = list_entries(dir, "", false);
        assert_eq!(entries.len(), 1);
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].name, "link");
    }
}
