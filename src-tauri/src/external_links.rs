const GUARDED_DOMAINS: [&str; 3] = ["claude.ai", "claude.com", "anthropic.com"];

pub fn is_web_url(url: &str) -> bool {
    let has_scheme = url.starts_with("https://") || url.starts_with("http://");
    has_scheme && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

pub fn needs_guarded_browser(url: &str) -> bool {
    let Some((_, rest)) = url.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host_port = authority.rsplit('@').next().unwrap_or_default();
    let host = host_port.split(':').next().unwrap_or_default().to_lowercase();
    GUARDED_DOMAINS
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_http_and_https_urls_are_web_urls() {
        assert!(is_web_url("https://example.com/a?b=c"));
        assert!(!is_web_url("file:///etc/passwd"));
        assert!(!is_web_url("https://example.com\nopen -a Terminal"));
    }

    #[test]
    fn claude_and_anthropic_hosts_must_use_the_guarded_browser() {
        assert!(needs_guarded_browser("https://claude.ai/chat/1"));
        assert!(needs_guarded_browser("https://docs.anthropic.com/en/docs"));
        assert!(needs_guarded_browser("https://anthropic.com"));
        assert!(needs_guarded_browser("https://user@CLAUDE.COM:443/x"));
    }

    #[test]
    fn look_alike_hosts_are_ordinary_links() {
        assert!(!needs_guarded_browser("https://evil-anthropic.com/"));
        assert!(!needs_guarded_browser("https://anthropic.com.evil.io/"));
        assert!(!needs_guarded_browser("https://example.com/claude.ai"));
    }
}
