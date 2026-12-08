use std::collections::HashMap;
use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SkillItem {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub argument_hint: Option<String>,
    pub scope: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginCommand {
    pub name: String,
    pub invocation: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginItem {
    pub id: String,
    pub name: String,
    pub marketplace: String,
    pub version: String,
    pub scope: String,
    pub description: Option<String>,
    pub commands: Vec<PluginCommand>,
    pub skills: Vec<SkillItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsSnapshot {
    pub skills: Vec<SkillItem>,
    pub plugins: Vec<PluginItem>,
}

pub fn list_extensions(claude_root: &Path, cwd: Option<&Path>) -> ExtensionsSnapshot {
    let mut skills = Vec::new();
    skills.extend(scan_skills_dir(&claude_root.join("skills"), "user", "user"));
    if let Some(cwd) = cwd {
        skills.extend(scan_skills_dir(
            &cwd.join(".claude").join("skills"),
            "project",
            "project",
        ));
    }
    let plugins = scan_plugins(&claude_root.join("plugins").join("installed_plugins.json"));
    ExtensionsSnapshot { skills, plugins }
}

fn scan_skills_dir(dir: &Path, scope: &str, source: &str) -> Vec<SkillItem> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let skill_file = path.join("SKILL.md");
        if !skill_file.is_file() {
            continue;
        }
        let Ok(content) = fs::read_to_string(&skill_file) else {
            continue;
        };
        let slug = entry.file_name().to_string_lossy().into_owned();
        let meta = parse_frontmatter(&content);
        let name = meta
            .get("name")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(&slug)
            .to_string();
        let description = meta.get("description").cloned().unwrap_or_default();
        let argument_hint = meta
            .get("argument-hint")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        items.push(SkillItem {
            slug,
            name,
            description,
            argument_hint,
            scope: scope.to_string(),
            source: source.to_string(),
        });
    }
    items.sort_by(|a, b| a.slug.cmp(&b.slug));
    items
}

fn scan_plugins(installed_path: &Path) -> Vec<PluginItem> {
    let Ok(raw) = fs::read_to_string(installed_path) else {
        return Vec::new();
    };
    let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(plugins_map) = doc.get("plugins").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut plugins = Vec::new();
    for (id, entries) in plugins_map {
        let Some(entry_list) = entries.as_array() else {
            continue;
        };
        let (name, marketplace) = split_plugin_id(id);
        for entry in entry_list {
            let Some(install_path) = entry.get("installPath").and_then(Value::as_str) else {
                continue;
            };
            let root = Path::new(install_path);
            if !root.is_dir() {
                continue;
            }
            let scope = entry
                .get("scope")
                .and_then(Value::as_str)
                .unwrap_or("user")
                .to_string();
            let version = entry
                .get("version")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let description = read_plugin_description(root);
            let commands = scan_plugin_commands(&root.join("commands"), &name);
            let skills = scan_skills_dir(&root.join("skills"), "plugin", &name);
            plugins.push(PluginItem {
                id: id.clone(),
                name: name.clone(),
                marketplace: marketplace.clone(),
                version,
                scope,
                description,
                commands,
                skills,
            });
        }
    }
    plugins.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.scope.cmp(&b.scope)));
    plugins
}

fn split_plugin_id(id: &str) -> (String, String) {
    match id.rsplit_once('@') {
        Some((name, marketplace)) => (name.to_string(), marketplace.to_string()),
        None => (id.to_string(), String::new()),
    }
}

fn read_plugin_description(plugin_root: &Path) -> Option<String> {
    let manifest = plugin_root.join(".claude-plugin").join("plugin.json");
    let raw = fs::read_to_string(manifest).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    value
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn scan_plugin_commands(dir: &Path, plugin_name: &str) -> Vec<PluginCommand> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut commands = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("md") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let Ok(content) = fs::read_to_string(&path) else {
            continue;
        };
        let meta = parse_frontmatter(&content);
        let name = meta
            .get("name")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(stem)
            .to_string();
        let description = meta.get("description").cloned().unwrap_or_default();
        commands.push(PluginCommand {
            name,
            invocation: format!("/{plugin_name}:{stem}"),
            description,
        });
    }
    commands.sort_by(|a, b| a.invocation.cmp(&b.invocation));
    commands
}

fn parse_frontmatter(markdown: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let trimmed = markdown.trim_start_matches('\u{feff}');
    let mut lines = trimmed.lines();
    if lines.next().map(str::trim) != Some("---") {
        return out;
    }
    let mut fm_lines = Vec::new();
    let mut closed = false;
    for line in lines {
        let t = line.trim();
        if t == "---" || t == "..." {
            closed = true;
            break;
        }
        fm_lines.push(line);
    }
    if !closed {
        return out;
    }

    let mut i = 0;
    while i < fm_lines.len() {
        let line = fm_lines[i];
        let trimmed_line = line.trim();
        if trimmed_line.is_empty() || trimmed_line.starts_with('#') || line.starts_with([' ', '\t']) {
            i += 1;
            continue;
        }
        let Some((raw_key, raw_val)) = line.split_once(':') else {
            i += 1;
            continue;
        };
        let key = raw_key.trim().to_string();
        let val = raw_val.trim();
        if is_block_scalar(val) {
            let folded = val.starts_with('>');
            i += 1;
            let mut block_lines = Vec::new();
            while i < fm_lines.len() {
                let next = fm_lines[i];
                if !next.trim().is_empty() && !next.starts_with([' ', '\t']) {
                    break;
                }
                block_lines.push(next);
                i += 1;
            }
            out.insert(key, render_block_scalar(&block_lines, folded));
            continue;
        }
        out.insert(key, unquote(val));
        i += 1;
    }
    out
}

fn is_block_scalar(val: &str) -> bool {
    matches!(val, "|" | "|-" | "|+" | ">" | ">-" | ">+")
}

fn render_block_scalar(lines: &[&str], folded: bool) -> String {
    let min_indent = lines
        .iter()
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.len() - l.trim_start_matches([' ', '\t']).len())
        .min()
        .unwrap_or(0);
    let stripped: Vec<&str> = lines
        .iter()
        .map(|l| {
            if l.trim().is_empty() {
                ""
            } else {
                &l[min_indent.min(l.len())..]
            }
        })
        .collect();
    if !folded {
        return stripped.join("\n").trim().to_string();
    }
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in stripped {
        if line.is_empty() {
            if !current.is_empty() {
                paragraphs.push(current.join(" "));
                current.clear();
            }
        } else {
            current.push(line.trim());
        }
    }
    if !current.is_empty() {
        paragraphs.push(current.join(" "));
    }
    paragraphs.join("\n\n").trim().to_string()
}

fn unquote(val: &str) -> String {
    if val.len() >= 2
        && ((val.starts_with('"') && val.ends_with('"'))
            || (val.starts_with('\'') && val.ends_with('\'')))
    {
        val[1..val.len() - 1].to_string()
    } else {
        val.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::new_uuid_v4;

    #[test]
    fn lists_user_project_skills_and_plugins_with_commands_and_skills() {
        let root = std::env::temp_dir().join(format!(
            "claude-helm-ext-{}-{}",
            std::process::id(),
            new_uuid_v4()
        ));
        let claude_root = root.join("claude");
        let project_root = root.join("project");

        // User skill with literal block description and argument-hint
        let user_skill = claude_root.join("skills").join("review-pr");
        fs::create_dir_all(&user_skill).unwrap();
        fs::write(
            user_skill.join("SKILL.md"),
            "---\nname: Review PR\ndescription: |\n  Review pull requests carefully.\n  Focus on correctness.\nargument-hint: \"[pr-number]\"\n---\n\nBody\n",
        )
        .unwrap();

        // Project skill with folded block description
        let proj_skill = project_root.join(".claude").join("skills").join("deploy");
        fs::create_dir_all(&proj_skill).unwrap();
        fs::write(
            proj_skill.join("SKILL.md"),
            "---\nname: deploy\ndescription: >\n  Deploy the app\n  to staging.\n---\n",
        )
        .unwrap();

        // Installed plugin
        let plugin_install = root.join("plugin-cache").join("my-plugin");
        fs::create_dir_all(plugin_install.join(".claude-plugin")).unwrap();
        fs::create_dir_all(plugin_install.join("commands")).unwrap();
        fs::create_dir_all(plugin_install.join("skills").join("lint")).unwrap();
        fs::write(
            plugin_install.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"my-plugin","description":"Helpful plugin"}"#,
        )
        .unwrap();
        fs::write(
            plugin_install.join("commands").join("check.md"),
            "---\ndescription: Run all checks\n---\nRun checks.\n",
        )
        .unwrap();
        fs::write(
            plugin_install.join("skills").join("lint").join("SKILL.md"),
            "---\nname: lint\ndescription: Lint workspace\n---\n",
        )
        .unwrap();

        let missing_install = root.join("plugin-cache").join("missing");
        fs::create_dir_all(claude_root.join("plugins")).unwrap();
        fs::write(
            claude_root.join("plugins").join("installed_plugins.json"),
            serde_json::json!({
                "plugins": {
                    "my-plugin@official": [{
                        "scope": "user",
                        "installPath": plugin_install,
                        "version": "1.2.3"
                    }],
                    "ghost@official": [{
                        "scope": "user",
                        "installPath": missing_install,
                        "version": "0.0.1"
                    }]
                }
            })
            .to_string(),
        )
        .unwrap();

        let snap = list_extensions(&claude_root, Some(&project_root));
        assert_eq!(snap.skills.len(), 2);
        assert_eq!(
            snap.skills[0],
            SkillItem {
                slug: "review-pr".into(),
                name: "Review PR".into(),
                description: "Review pull requests carefully.\nFocus on correctness.".into(),
                argument_hint: Some("[pr-number]".into()),
                scope: "user".into(),
                source: "user".into(),
            }
        );
        assert_eq!(
            snap.skills[1],
            SkillItem {
                slug: "deploy".into(),
                name: "deploy".into(),
                description: "Deploy the app to staging.".into(),
                argument_hint: None,
                scope: "project".into(),
                source: "project".into(),
            }
        );

        assert_eq!(snap.plugins.len(), 1);
        assert_eq!(
            snap.plugins[0],
            PluginItem {
                id: "my-plugin@official".into(),
                name: "my-plugin".into(),
                marketplace: "official".into(),
                version: "1.2.3".into(),
                scope: "user".into(),
                description: Some("Helpful plugin".into()),
                commands: vec![PluginCommand {
                    name: "check".into(),
                    invocation: "/my-plugin:check".into(),
                    description: "Run all checks".into(),
                }],
                skills: vec![SkillItem {
                    slug: "lint".into(),
                    name: "lint".into(),
                    description: "Lint workspace".into(),
                    argument_hint: None,
                    scope: "plugin".into(),
                    source: "my-plugin".into(),
                }],
            }
        );

        fs::remove_dir_all(&root).unwrap();
    }
}
