use crate::git_ops::{resolve_repo_path, run_git, GitError, GIT_OP_TIMEOUT};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitContext {
    recent_commits: Vec<String>,
    conventions: Vec<(String, String)>,
}

fn commit_sections(markdown: &str) -> String {
    let mut level = 0;
    let mut selected = Vec::new();
    for line in markdown.lines() {
        let title = line.trim_start_matches('#');
        let depth = line.len() - title.len();
        if (1..=6).contains(&depth) && title.starts_with(' ') {
            if depth <= level {
                level = 0;
            }
            if level == 0 && (title.to_lowercase().contains("commit") || title.contains("提交")) {
                level = depth;
            }
        }
        if level > 0 {
            selected.push(line);
        }
    }
    selected.join("\n")
}

pub async fn collect(git: &Path, cwd: &Path, rel: &str) -> Result<CommitContext, GitError> {
    let repo = resolve_repo_path(cwd, rel)?;
    let (log, template) = tokio::join!(
        run_git(git, &repo, &["log", "-10", "--no-decorate", "--no-show-signature", "--format=%B%x00"], GIT_OP_TIMEOUT),
        run_git(git, &repo, &["config", "--path", "--get", "commit.template"], GIT_OP_TIMEOUT)
    );
    let recent_commits = String::from_utf8_lossy(&log.stdout)
        .split('\0')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(1200).collect())
        .collect();
    let template_path = String::from_utf8_lossy(&template.stdout);
    let mut conventions = Vec::new();
    let mut remaining = 8000;
    for name in [
        ".commitquill.md", "commitlint.config.js", "commitlint.config.cjs", "commitlint.config.mjs",
        "commitlint.config.ts", ".commitlintrc", ".commitlintrc.json", ".commitlintrc.yaml", ".commitlintrc.yml",
        ".commitlintrc.js", ".commitlintrc.cjs", "package.json", ".gitmessage", template_path.trim(),
        "CONTRIBUTING.md", ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md",
    ] {
        if remaining == 0 {
            break;
        }
        if name.is_empty() || conventions.iter().any(|(n, _)| n == name) {
            continue;
        }
        let Ok(path) = tokio::fs::canonicalize(repo.join(name)).await else { continue };
        if !path.starts_with(&repo) {
            continue;
        }
        let Ok(meta) = tokio::fs::metadata(&path).await else { continue };
        if !meta.is_file() || meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(mut contents) = tokio::fs::read_to_string(path).await else { continue };
        if name.ends_with("CONTRIBUTING.md") {
            contents = commit_sections(&contents);
        } else if name == "package.json" {
            let Ok(package) = serde_json::from_str::<serde_json::Value>(&contents) else { continue };
            let Some(config) = package.get("commitlint") else { continue };
            contents = config.to_string();
        }
        let excerpt: String = contents.trim().chars().take(remaining.min(2000)).collect();
        if !excerpt.is_empty() {
            remaining -= excerpt.chars().count();
            conventions.push((name.to_owned(), excerpt));
        }
    }
    Ok(CommitContext {
        recent_commits,
        conventions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_ops::tests::{git_sync_cmd, init_repo, TempDir};

    #[tokio::test]
    async fn samples_selected_repo_history_and_commit_rules() {
        let workspace = TempDir::new("commit-context");
        let repo = workspace.path.join("service");
        init_repo(&repo);
        let git = Path::new("git");
        let empty = collect(git, &workspace.path, "service").await.unwrap();
        assert!(empty.recent_commits.is_empty());
        git_sync_cmd(&repo, &["commit", "--allow-empty", "-m", "fix(api): 修复校验"]);
        std::fs::write(repo.join("CONTRIBUTING.md"),
            "# Setup\nSkip this.\n## 提交规范\nUse a scope.\n## Tests\nRun checks.").unwrap();
        std::fs::write(repo.join("template.txt"), "ticket: subject").unwrap();
        git_sync_cmd(&repo, &["config", "commit.template", "template.txt"]);
        let ctx = collect(git, &workspace.path, "service").await.unwrap();
        assert_eq!(ctx.recent_commits, ["fix(api): 修复校验"]);
        assert!(ctx.conventions.contains(&("template.txt".into(), "ticket: subject".into())));
        assert!(ctx.conventions.contains(&("CONTRIBUTING.md".into(), "## 提交规范\nUse a scope.".into())));
    }
}
