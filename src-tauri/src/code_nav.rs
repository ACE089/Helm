//! Precision Java / Kotlin semantic symbol navigation and workspace type index.
//!
//! Resolves `package` / `import` scopes, type inheritance (`extends` / `implements`),
//! lexical block-scoped variable types, chained return types & generic containers,
//! visibility gates, and method overload arity so Find Usages and Go-to-Definition
//! strictly bind to the target symbol's compatible type family.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::project_files::{
    canonicalize_cwd, is_java_identifier, to_posix_rel, ProjectFileError, WorkspaceSymbolMatch,
    MAX_TEXT_BYTES,
};

const MAX_SYMBOL_MATCHES: usize = 150;
const BINARY_CHECK_BYTES: usize = 8 * 1024;
const MAX_CACHED_WORKSPACES: usize = 4;
const INDEX_TTL: Duration = Duration::from_secs(15);
const MAX_INDEXED_FILES: usize = 30_000;

#[derive(Debug, Clone, Default)]
pub struct SearchSymbolOptions<'a> {
    pub symbol: &'a str,
    pub mode: &'a str,
    pub exts: &'a [String],
    pub source_path: Option<&'a str>,
    pub source_line: Option<usize>,
    pub owner_type: Option<&'a str>,
    pub owner_package: Option<&'a str>,
    pub arity: Option<usize>,
    pub receiver_expr: Option<&'a str>,
    pub call_kind: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Visibility {
    Private,
    PackagePrivate,
    Protected,
    Public,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TypeRef {
    name: String,
    outer: Option<String>,
    generic_args: Vec<String>,
}

impl TypeRef {
    fn simple(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            outer: None,
            generic_args: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TypeId {
    package: Option<String>,
    name: String,
}

#[derive(Debug, Clone)]
struct MethodSummary {
    name: String,
    line: usize,
    offset: usize,
    return_type: Option<TypeRef>,
    visibility: Visibility,
    min_arity: usize,
    max_arity: usize,
    params: Vec<(String, TypeRef)>,
    body_open_brace: Option<usize>,
    body_close_brace: Option<usize>,
}

impl MethodSummary {
    fn accepts_arity(&self, arg_count: usize) -> bool {
        arg_count >= self.min_arity && arg_count <= self.max_arity
    }
}

#[derive(Debug, Clone)]
struct FieldSummary {
    ty: TypeRef,
    line: usize,
    offset: usize,
    visibility: Visibility,
}

#[derive(Debug, Clone)]
struct TypeSummary {
    name: String,
    open_brace: Option<usize>,
    close_brace: Option<usize>,
    supertypes: Vec<String>,
    fields: HashMap<String, FieldSummary>,
    methods: Vec<MethodSummary>,
}

#[derive(Debug, Clone, Default)]
struct FileImports {
    package: Option<String>,
    /// SimpleName -> package path (`com/foo`)
    explicit_types: HashMap<String, String>,
    /// Wildcard package paths (`com/foo`)
    wildcard_packages: Vec<String>,
    /// Static member name -> (OwnerType, package)
    static_members: HashMap<String, (String, String)>,
    /// Static wildcard imports -> (OwnerType, package)
    static_wildcards: Vec<(String, String)>,
}

impl FileImports {
    fn resolve_type_package(&self, type_name: &str) -> Option<String> {
        if let Some(pkg) = self.explicit_types.get(type_name) {
            return Some(pkg.clone());
        }
        None
    }

    fn references_package_or_type(&self, type_id: &TypeId) -> bool {
        if let Some(ref target_pkg) = type_id.package {
            if self.package.as_deref() == Some(target_pkg.as_str()) {
                return true;
            }
            if self.explicit_types.get(&type_id.name).map(String::as_str) == Some(target_pkg.as_str()) {
                return true;
            }
            if self.wildcard_packages.iter().any(|w| w == target_pkg) {
                return true;
            }
            if self
                .static_wildcards
                .iter()
                .any(|(t, p)| t == &type_id.name && p == target_pkg)
            {
                return true;
            }
            if self
                .static_members
                .values()
                .any(|(t, p)| t == &type_id.name && p == target_pkg)
            {
                return true;
            }
            return false;
        }
        true
    }
}

#[derive(Debug, Clone)]
struct ParsedJvmFile {
    rel_path: String,
    imports: FileImports,
    types: Vec<TypeSummary>,
}

impl ParsedJvmFile {
    fn enclosing_type_at(&self, offset: usize) -> Option<&TypeSummary> {
        // Iterate in reverse so nested inner classes take priority over their outer class.
        for ty in self.types.iter().rev() {
            if let (Some(open), Some(close)) = (ty.open_brace, ty.close_brace) {
                if open <= offset && offset < close {
                    return Some(ty);
                }
            }
        }
        None
    }

    fn enclosing_types_at(&self, offset: usize) -> Vec<&TypeSummary> {
        let mut out = Vec::new();
        for ty in self.types.iter().rev() {
            if let (Some(open), Some(close)) = (ty.open_brace, ty.close_brace) {
                if open <= offset && offset < close {
                    out.push(ty);
                }
            }
        }
        out
    }

    fn enclosing_method_at(&self, offset: usize) -> Option<(&TypeSummary, &MethodSummary)> {
        for ty in self.types.iter().rev() {
            if let (Some(open), Some(close)) = (ty.open_brace, ty.close_brace) {
                if open <= offset && offset < close {
                    for m in &ty.methods {
                        if let (Some(mo), Some(mc)) = (m.body_open_brace, m.body_close_brace) {
                            if mo <= offset && offset < mc {
                                return Some((ty, m));
                            }
                        }
                    }
                    return None;
                }
            }
        }
        None
    }
}

// ---------------------------------------------------------------------------
// Low-level lexical & byte scanning helpers
// ---------------------------------------------------------------------------

#[inline]
fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn is_type_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_uppercase() {
        return false;
    }
    if !bytes.iter().all(|&b| is_ident_byte(b)) {
        return false;
    }
    // Single uppercase letter like generic `T` or PascalCase (`DataService`), exclude ALL_CAPS constants like `MAX_VALUE`.
    if bytes.len() == 1 {
        return true;
    }
    bytes.iter().any(u8::is_ascii_lowercase)
}

fn contains_whole_word(haystack: &[u8], word: &[u8]) -> bool {
    if word.is_empty() || haystack.len() < word.len() {
        return false;
    }
    let mut from = 0;
    while from + word.len() <= haystack.len() {
        let Some(pos) = haystack[from..]
            .windows(word.len())
            .position(|w| w == word)
        else {
            break;
        };
        let idx = from + pos;
        let end = idx + word.len();
        let left_ok = idx == 0 || !is_ident_byte(haystack[idx - 1]);
        let right_ok = end == haystack.len() || !is_ident_byte(haystack[end]);
        if left_ok && right_ok {
            return true;
        }
        from = idx + 1;
    }
    false
}

/// Mask comments (`//`, `/* */`) and string/char/text-block literals with ASCII spaces
/// while preserving newlines and exact byte length.
pub(crate) fn mask_java_like_source(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len());
    let mut i = 0;
    while i < src.len() {
        let b = src[i];
        let next = src.get(i + 1).copied();
        if b == b'/' && next == Some(b'/') {
            while i < src.len() && src[i] != b'\n' && src[i] != b'\r' {
                out.push(b' ');
                i += 1;
            }
        } else if b == b'/' && next == Some(b'*') {
            out.extend_from_slice(b"  ");
            i += 2;
            while i < src.len() && !(src[i] == b'*' && src.get(i + 1) == Some(&b'/')) {
                out.push(if src[i] == b'\n' || src[i] == b'\r' {
                    src[i]
                } else {
                    b' '
                });
                i += 1;
            }
            if i + 1 < src.len() {
                out.extend_from_slice(b"  ");
                i += 2;
            }
        } else if b == b'"' && next == Some(b'"') && src.get(i + 2) == Some(&b'"') {
            out.extend_from_slice(b"\"\"\"");
            i += 3;
            while i < src.len()
                && !(src[i] == b'"'
                    && src.get(i + 1) == Some(&b'"')
                    && src.get(i + 2) == Some(&b'"'))
            {
                if src[i] == b'\\' && i + 1 < src.len() {
                    out.push(b' ');
                    out.push(if src[i + 1] == b'\n' || src[i + 1] == b'\r' {
                        src[i + 1]
                    } else {
                        b' '
                    });
                    i += 2;
                } else {
                    out.push(if src[i] == b'\n' || src[i] == b'\r' {
                        src[i]
                    } else {
                        b' '
                    });
                    i += 1;
                }
            }
            if i + 2 < src.len() {
                out.extend_from_slice(b"\"\"\"");
                i += 3;
            }
        } else if b == b'"' || b == b'\'' {
            let quote = b;
            out.push(quote);
            i += 1;
            while i < src.len() && src[i] != quote && src[i] != b'\n' && src[i] != b'\r' {
                if src[i] == b'\\' && i + 1 < src.len() {
                    out.push(b' ');
                    out.push(if src[i + 1] == b'\n' || src[i + 1] == b'\r' {
                        src[i + 1]
                    } else {
                        b' '
                    });
                    i += 2;
                } else {
                    out.push(b' ');
                    i += 1;
                }
            }
            if i < src.len() && src[i] == quote {
                out.push(quote);
                i += 1;
            }
        } else {
            out.push(b);
            i += 1;
        }
    }
    out
}

fn skip_ws_fwd(bytes: &[u8], mut pos: usize) -> usize {
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    pos
}

fn prev_non_ws(bytes: &[u8], pos: usize) -> Option<usize> {
    let mut i = pos;
    while i > 0 {
        i -= 1;
        if !bytes[i].is_ascii_whitespace() {
            return Some(i);
        }
    }
    None
}

fn word_ending_at(bytes: &[u8], end_inclusive: usize) -> &[u8] {
    let mut start = end_inclusive;
    while start > 0 && is_ident_byte(bytes[start - 1]) {
        start -= 1;
    }
    &bytes[start..=end_inclusive]
}

fn word_starting_at(bytes: &[u8], start: usize) -> &[u8] {
    let mut end = start;
    while end < bytes.len() && is_ident_byte(bytes[end]) {
        end += 1;
    }
    &bytes[start..end]
}

fn find_matching_delim(bytes: &[u8], open_pos: usize, open_b: u8, close_b: u8, limit: usize) -> Option<usize> {
    if bytes.get(open_pos) != Some(&open_b) {
        return None;
    }
    let max_end = (open_pos + limit).min(bytes.len());
    let mut depth = 0usize;
    let mut i = open_pos;
    while i < max_end {
        let b = bytes[i];
        if b == open_b {
            depth += 1;
        } else if b == close_b {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn find_matching_paren(bytes: &[u8], open_pos: usize, limit: usize) -> Option<usize> {
    find_matching_delim(bytes, open_pos, b'(', b')', limit)
}

fn find_matching_brace(bytes: &[u8], open_pos: usize) -> Option<usize> {
    find_matching_delim(bytes, open_pos, b'{', b'}', bytes.len())
}

fn build_line_starts(bytes: &[u8]) -> Vec<usize> {
    let mut starts = vec![0usize];
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            starts.push(idx + 1);
        }
    }
    starts
}

fn line_number_at(line_starts: &[usize], offset: usize) -> usize {
    match line_starts.binary_search(&offset) {
        Ok(i) => i + 1,
        Err(i) => i.max(1),
    }
}

fn is_java_non_decl_prev_word(word: &[u8]) -> bool {
    matches!(
        word,
        b"return"
            | b"new"
            | b"else"
            | b"case"
            | b"throw"
            | b"yield"
            | b"assert"
            | b"instanceof"
            | b"extends"
            | b"implements"
            | b"throws"
            | b"if"
            | b"for"
            | b"while"
            | b"switch"
            | b"catch"
            | b"synchronized"
    )
}

fn is_java_method_declaration_at(
    masked: &[u8],
    idx: usize,
    end_idx: usize,
    symbol: &[u8],
) -> bool {
    let next_pos = skip_ws_fwd(masked, end_idx);
    if masked.get(next_pos) != Some(&b'(') {
        return false;
    }
    let Some(prev) = prev_non_ws(masked, idx) else {
        return false;
    };
    let prev_byte = masked[prev];
    if prev_byte == b'.' || (prev_byte == b':' && prev > 0 && masked[prev - 1] == b':') {
        return false;
    }

    let Some(close_paren) = find_matching_paren(masked, next_pos, 4096) else {
        return false;
    };
    let after_paren = skip_ws_fwd(masked, close_paren + 1);
    let after_byte = masked.get(after_paren).copied();
    let valid_tail = match after_byte {
        Some(b'{' | b';' | b':' | b'=') => true,
        Some(b) if is_ident_byte(b) => {
            let kw = word_starting_at(masked, after_paren);
            kw == b"throws" || kw == b"default" || kw == b"where"
        }
        _ => false,
    };
    if !valid_tail {
        return false;
    }

    if prev_byte == b'>' || prev_byte == b']' {
        return true;
    }
    if is_ident_byte(prev_byte) {
        let prev_word = word_ending_at(masked, prev);
        return !is_java_non_decl_prev_word(prev_word);
    }
    if matches!(prev_byte, b'{' | b';' | b'}')
        && symbol.first().is_some_and(u8::is_ascii_uppercase)
    {
        return matches!(after_byte, Some(b'{'))
            || (after_byte.is_some_and(is_ident_byte)
                && word_starting_at(masked, after_paren) == b"throws");
    }
    false
}

/// Count top-level comma-separated arguments inside `(...)` starting at `open_paren`.
fn count_call_args(masked: &[u8], open_paren: usize) -> Option<usize> {
    let close_paren = find_matching_paren(masked, open_paren, 8192)?;
    let inner = &masked[open_paren + 1..close_paren];
    if inner.iter().all(u8::is_ascii_whitespace) {
        return Some(0);
    }
    let mut count = 1usize;
    let mut paren = 0i32;
    let mut bracket = 0i32;
    let mut brace = 0i32;
    let mut angle = 0i32;
    for (i, &b) in inner.iter().enumerate() {
        match b {
            b'(' => paren += 1,
            b')' => paren = (paren - 1).max(0),
            b'[' => bracket += 1,
            b']' => bracket = (bracket - 1).max(0),
            b'{' => brace += 1,
            b'}' => brace = (brace - 1).max(0),
            b'<' if paren == 0 && bracket == 0 && brace == 0 => {
                // Only treat `<` as generic open when not a comparison (`< `, `<=`, `<<`).
                let next = inner.get(i + 1).copied().unwrap_or(b' ');
                if next.is_ascii_alphabetic() || next == b'?' || next == b'_' {
                    angle += 1;
                }
            }
            b'>' if angle > 0 && paren == 0 && bracket == 0 && brace == 0 => {
                let prev = i.checked_sub(1).and_then(|p| inner.get(p).copied()).unwrap_or(b' ');
                if prev != b'-' && prev != b'=' {
                    angle -= 1;
                }
            }
            b',' if paren == 0 && bracket == 0 && brace == 0 && angle == 0 => {
                count += 1;
            }
            _ => {}
        }
    }
    Some(count)
}

fn split_top_level<'a>(text: &'a str, sep: char) -> Vec<&'a str> {
    let mut parts = Vec::new();
    let mut paren = 0i32;
    let mut bracket = 0i32;
    let mut brace = 0i32;
    let mut angle = 0i32;
    let mut start = 0usize;
    for (i, ch) in text.char_indices() {
        match ch {
            '(' => paren += 1,
            ')' => paren = (paren - 1).max(0),
            '[' => bracket += 1,
            ']' => bracket = (bracket - 1).max(0),
            '{' => brace += 1,
            '}' => brace = (brace - 1).max(0),
            '<' => angle += 1,
            '>' => angle = (angle - 1).max(0),
            c if c == sep && paren == 0 && bracket == 0 && brace == 0 && angle == 0 => {
                parts.push(&text[start..i]);
                start = i + c.len_utf8();
            }
            _ => {}
        }
    }
    parts.push(&text[start..]);
    parts
}

/// Strip leading Java/Kotlin annotations (`@Foo`, `@Foo(a = 1)`) and modifiers from a slice.
fn strip_annotations_and_modifiers(raw: &str) -> &str {
    let mut s = raw.trim();
    loop {
        if let Some(rest) = s.strip_prefix('@') {
            let bytes = rest.as_bytes();
            let mut i = 0;
            while i < bytes.len() && (is_ident_byte(bytes[i]) || bytes[i] == b'.') {
                i += 1;
            }
            let after_name = rest[i..].trim_start();
            if after_name.starts_with('(') {
                if let Some(close) = find_matching_paren(after_name.as_bytes(), 0, 2048) {
                    s = after_name[close + 1..].trim_start();
                    continue;
                }
            }
            s = after_name;
            continue;
        }
        let mut matched_mod = false;
        for kw in [
            "public",
            "protected",
            "private",
            "static",
            "final",
            "abstract",
            "synchronized",
            "native",
            "transient",
            "volatile",
            "strictfp",
            "default",
            "override",
            "open",
            "internal",
            "suspend",
            "inline",
            "vararg",
            "lateinit",
            "const",
            "val",
            "var",
        ] {
            if let Some(rest) = s.strip_prefix(kw) {
                if rest.is_empty() || !is_ident_byte(rest.as_bytes()[0]) {
                    s = rest.trim_start();
                    matched_mod = true;
                    break;
                }
            }
        }
        if !matched_mod {
            break;
        }
    }
    s
}

/// Parse a type reference like `Map<String, List<ArchiveService>>`, `Outer.Inner[]`, `ArchiveService?`.
fn parse_type_ref(raw: &str) -> Option<TypeRef> {
    let mut s = strip_annotations_and_modifiers(raw).trim();
    // Skip leading method type parameter block `<T, R>` if accidentally included.
    if s.starts_with('<') {
        if let Some(close) = find_matching_delim(s.as_bytes(), 0, b'<', b'>', 1024) {
            s = s[close + 1..].trim_start();
        }
    }
    // Strip array suffix `[]`, varargs `...`, nullable `?`.
    loop {
        let trimmed = s.trim_end();
        if let Some(r) = trimmed.strip_suffix("[]") {
            s = r.trim_end();
        } else if let Some(r) = trimmed.strip_suffix("...") {
            s = r.trim_end();
        } else if let Some(r) = trimmed.strip_suffix('?') {
            s = r.trim_end();
        } else {
            s = trimmed;
            break;
        }
    }
    if s.is_empty() {
        return None;
    }

    let (base, generic_args) = if let Some(lt) = s.find('<') {
        let base_part = s[..lt].trim();
        let close = find_matching_delim(s.as_bytes(), lt, b'<', b'>', 1024);
        let args = if let Some(gt) = close {
            split_top_level(&s[lt + 1..gt], ',')
                .into_iter()
                .filter_map(|arg| {
                    let a = arg.trim();
                    let a = a
                        .strip_prefix("? extends ")
                        .or_else(|| a.strip_prefix("? super "))
                        .or_else(|| a.strip_prefix("out "))
                        .or_else(|| a.strip_prefix("in "))
                        .unwrap_or(a)
                        .trim();
                    parse_type_ref(a).map(|t| t.name)
                })
                .collect()
        } else {
            Vec::new()
        };
        (base_part, args)
    } else {
        (s, Vec::new())
    };

    let base = base.trim();
    if base.is_empty() {
        return None;
    }
    let (outer, simple) = if let Some((left, right)) = base.rsplit_once('.') {
        let simple_outer = left.rsplit('.').next().unwrap_or(left).trim();
        let outer_opt = if is_type_name(simple_outer) {
            Some(simple_outer.to_string())
        } else {
            None
        };
        (outer_opt, right.trim())
    } else {
        (None, base)
    };

    if !is_type_name(simple) {
        return None;
    }
    Some(TypeRef {
        name: simple.to_string(),
        outer,
        generic_args,
    })
}

fn parse_imports(masked_str: &str) -> FileImports {
    let mut imports = FileImports::default();
    for line in masked_str.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if imports.package.is_none() {
            if let Some(rest) = trimmed.strip_prefix("package") {
                if rest.starts_with(char::is_whitespace) {
                    let pkg = rest.trim().trim_end_matches(';').trim();
                    if !pkg.is_empty()
                        && pkg.split('.').all(|seg| !seg.is_empty() && is_java_identifier(seg))
                    {
                        imports.package = Some(pkg.replace('.', "/"));
                        continue;
                    }
                }
            }
        }
        if let Some(rest) = trimmed.strip_prefix("import") {
            if !rest.starts_with(char::is_whitespace) {
                continue;
            }
            let rest = rest.trim().trim_end_matches(';').trim();
            let (is_static, path) = if let Some(after_static) = rest.strip_prefix("static") {
                if after_static.starts_with(char::is_whitespace) {
                    (true, after_static.trim())
                } else {
                    (false, rest)
                }
            } else {
                (false, rest)
            };
            // Kotlin `import a.b.Foo as Bar`
            let (import_path, alias) = if let Some((lhs, rhs)) = path.split_once(" as ") {
                (lhs.trim(), Some(rhs.trim()))
            } else {
                (path, None)
            };
            if let Some(prefix) = import_path.strip_suffix(".*") {
                if is_static {
                    let segs: Vec<&str> = prefix.split('.').collect();
                    if let Some(&owner) = segs.last() {
                        if is_type_name(owner) {
                            let pkg = segs[..segs.len() - 1].join("/");
                            imports.static_wildcards.push((owner.to_string(), pkg));
                        }
                    }
                } else {
                    let pkg = prefix.replace('.', "/");
                    if !imports.wildcard_packages.contains(&pkg) {
                        imports.wildcard_packages.push(pkg);
                    }
                }
            } else {
                let segs: Vec<&str> = import_path.split('.').collect();
                if segs.len() >= 2 {
                    let last = segs[segs.len() - 1];
                    if is_static && segs.len() >= 3 {
                        let owner = segs[segs.len() - 2];
                        let member = alias.unwrap_or(last);
                        if is_type_name(owner) && is_java_identifier(member) {
                            let pkg = segs[..segs.len() - 2].join("/");
                            imports
                                .static_members
                                .entry(member.to_string())
                                .or_insert_with(|| (owner.to_string(), pkg));
                        }
                    } else {
                        let bound = alias.unwrap_or(last);
                        if is_type_name(bound) {
                            let pkg = segs[..segs.len() - 1].join("/");
                            imports.explicit_types.entry(bound.to_string()).or_insert(pkg);
                        }
                    }
                }
            }
        }
    }
    imports
}

fn parse_supertypes(header_after_name: &str) -> Vec<String> {
    let mut s = header_after_name.trim();
    // Skip type parameters `<T extends Foo>` right after class name.
    if s.starts_with('<') {
        if let Some(close) = find_matching_delim(s.as_bytes(), 0, b'<', b'>', 2048) {
            s = s[close + 1..].trim_start();
        }
    }
    // Skip Kotlin primary constructor `(...)` or Java record components `(...)`.
    if s.starts_with('(') {
        if let Some(close) = find_matching_paren(s.as_bytes(), 0, 4096) {
            s = s[close + 1..].trim_start();
        }
    }
    let mut supertypes = Vec::new();
    let push_list = |clause: &str, out: &mut Vec<String>| {
        for raw_item in split_top_level(clause, ',') {
            let item = raw_item.trim();
            // Kotlin constructor call `BaseService(arg)` -> strip `(...)`
            let item = item.split('(').next().unwrap_or(item).trim();
            // Kotlin delegation `by delegate`
            let item = item.split(" by ").next().unwrap_or(item).trim();
            if let Some(tr) = parse_type_ref(item) {
                if !out.contains(&tr.name) {
                    out.push(tr.name);
                }
            }
        }
    };

    // Java `extends ... implements ...` or `permits ...`
    let cleaned = s.split(" permits ").next().unwrap_or(s);
    if cleaned.starts_with("extends ") || cleaned.starts_with("implements ") {
        if let Some(after_ext) = cleaned.strip_prefix("extends ") {
            if let Some((ext_part, impl_part)) = after_ext.split_once(" implements ") {
                push_list(ext_part, &mut supertypes);
                push_list(impl_part, &mut supertypes);
                return supertypes;
            }
            push_list(after_ext, &mut supertypes);
            return supertypes;
        }
        if let Some(after_impl) = cleaned.strip_prefix("implements ") {
            push_list(after_impl, &mut supertypes);
            return supertypes;
        }
    } else if let Some(after_colon) = cleaned.strip_prefix(':') {
        // Kotlin `: BaseClass(), SomeInterface`
        let before_where = after_colon.split(" where ").next().unwrap_or(after_colon);
        push_list(before_where, &mut supertypes);
    }
    supertypes
}

fn parse_method_params(params_str: &str) -> (usize, usize, Vec<(String, TypeRef)>) {
    let trimmed = params_str.trim();
    if trimmed.is_empty() {
        return (0, 0, Vec::new());
    }
    let mut min_arity = 0usize;
    let mut max_arity = 0usize;
    let mut has_varargs = false;
    let mut parsed_params = Vec::new();

    for raw_part in split_top_level(trimmed, ',') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        let has_default = part.contains('=');
        let before_default = part.split('=').next().unwrap_or(part).trim();
        let is_vararg = before_default.contains("...") || before_default.contains("vararg ");
        if is_vararg {
            has_varargs = true;
        } else {
            max_arity += 1;
            if !has_default {
                min_arity += 1;
            }
        }

        // Kotlin style: `name: Type`
        let stripped = strip_annotations_and_modifiers(before_default);
        if let Some((lhs, rhs)) = stripped.split_once(':') {
            let pname = lhs.trim();
            if is_java_identifier(pname) {
                if let Some(tr) = parse_type_ref(rhs) {
                    parsed_params.push((pname.to_string(), tr));
                }
            }
            continue;
        }

        // Java style: `Type<A> name` or `Type... name`
        let bytes = stripped.as_bytes();
        if let Some(last_end) = prev_non_ws(bytes, bytes.len()) {
            // Handle trailing `[]` on C-style parameter `String args[]`
            let mut name_end = last_end;
            while name_end > 0 && (bytes[name_end] == b']' || bytes[name_end] == b'[' || bytes[name_end].is_ascii_whitespace()) {
                name_end -= 1;
            }
            if is_ident_byte(bytes[name_end]) {
                let name_bytes = word_ending_at(bytes, name_end);
                let name_start = name_end + 1 - name_bytes.len();
                let pname = &stripped[name_start..=name_end];
                let type_part = stripped[..name_start].trim();
                if is_java_identifier(pname) {
                    if let Some(tr) = parse_type_ref(type_part) {
                        parsed_params.push((pname.to_string(), tr));
                    }
                }
            }
        }
    }

    if has_varargs {
        max_arity = usize::MAX;
    }
    (min_arity, max_arity, parsed_params)
}

fn parse_visibility_and_static(prefix: &str, type_kind: &str) -> (Visibility, bool) {
    let mut vis = if type_kind == "interface" {
        Visibility::Public
    } else {
        Visibility::PackagePrivate
    };
    let mut is_static = false;
    for tok in prefix.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$') {
        match tok {
            "public" => vis = Visibility::Public,
            "protected" => vis = Visibility::Protected,
            "private" => vis = Visibility::Private,
            "internal" => vis = Visibility::Public,
            "static" => is_static = true,
            _ => {}
        }
    }
    (vis, is_static)
}

fn parse_field_statement(
    stmt: &str,
    stmt_start: usize,
    line_starts: &[usize],
    type_kind: &str,
    out: &mut HashMap<String, FieldSummary>,
) {
    let visibility = parse_visibility_and_static(stmt.split('=').next().unwrap_or(stmt), type_kind).0;
    // Each name is a subslice of stmt, including subsequent comma-separated declarators.
    let mut insert = |name: &str, ty: TypeRef| {
        let offset = stmt_start + (name.as_ptr() as usize - stmt.as_ptr() as usize);
        out.insert(name.to_owned(), FieldSummary {
            ty, offset, visibility, line: line_number_at(line_starts, offset),
        });
    };
    let s = strip_annotations_and_modifiers(stmt).trim();
    if s.is_empty() || s.starts_with("class ") || s.starts_with("interface ") || s.starts_with("enum ") {
        return;
    }
    // Kotlin `val/var x: Type = ...` (`val`/`var` already stripped)
    if let Some((lhs, rhs)) = s.split_once(':') {
        let lhs_trim = lhs.trim();
        if is_java_identifier(lhs_trim) && !lhs_trim.contains(' ') {
            let rhs_type = rhs.split('=').next().unwrap_or(rhs).trim();
            if let Some(tr) = parse_type_ref(rhs_type) {
                insert(lhs_trim, tr);
                return;
            }
        }
    }

    // Java field: `Type<A, B> name [= init][, name2 [= init2]]`
    // Split off top-level declarators separated by `,` while preserving type prefix on the first declarator.
    let declarators = split_top_level(s, ',');
    if declarators.is_empty() {
        return;
    }
    let first_lhs = declarators[0].split('=').next().unwrap_or("").trim();
    // Skip method-like or invalid fragments containing `(` before `=`.
    if first_lhs.contains('(') || first_lhs.contains('{') {
        return;
    }
    let bytes = first_lhs.as_bytes();
    let Some(last) = prev_non_ws(bytes, bytes.len()) else {
        return;
    };
    if !is_ident_byte(bytes[last]) {
        return;
    }
    let first_name_bytes = word_ending_at(bytes, last);
    let name_start = last + 1 - first_name_bytes.len();
    let first_name = &first_lhs[name_start..=last];
    let type_part = first_lhs[..name_start].trim();
    if !is_java_identifier(first_name) || type_part.is_empty() {
        return;
    }
    let Some(type_ref) = parse_type_ref(type_part) else {
        return;
    };
    insert(first_name, type_ref.clone());

    for extra in declarators.iter().skip(1) {
        let var_lhs = extra.split('=').next().unwrap_or("").trim();
        if is_java_identifier(var_lhs) {
            insert(var_lhs, type_ref.clone());
        }
    }
}

fn parse_type_members(
    masked: &[u8],
    masked_str: &str,
    line_starts: &[usize],
    open_brace: usize,
    close_brace: usize,
    type_name: &str,
    type_kind: &str,
) -> (HashMap<String, FieldSummary>, Vec<MethodSummary>) {
    let mut fields = HashMap::new();
    let mut methods = Vec::new();
    if open_brace + 1 >= close_brace {
        return (fields, methods);
    }

    let mut depth = 0i32;
    let mut stmt_start = open_brace + 1;
    let mut i = open_brace + 1;

    while i < close_brace {
        let b = masked[i];
        if b == b'{' {
            if depth == 0 {
                let header = &masked_str[stmt_start..i];
                if !try_parse_method_from_header(
                    masked,
                    masked_str,
                    line_starts,
                    stmt_start,
                    i,
                    Some(i),
                    type_name,
                    type_kind,
                    &mut methods,
                ) {
                    // Could be nested type or initializer block; skip its body.
                    let _ = header;
                }
            }
            depth += 1;
            i += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                stmt_start = i + 1;
            }
            i += 1;
        } else if b == b';' && depth == 0 {
            let stmt = &masked_str[stmt_start..i];
            if !try_parse_method_from_header(
                masked,
                masked_str,
                line_starts,
                stmt_start,
                i,
                None,
                type_name,
                type_kind,
                &mut methods,
            ) {
                parse_field_statement(stmt, stmt_start, line_starts, type_kind, &mut fields);
            }
            stmt_start = i + 1;
            i += 1;
        } else {
            i += 1;
        }
    }
    (fields, methods)
}

#[allow(clippy::too_many_arguments)]
fn try_parse_method_from_header(
    masked: &[u8],
    masked_str: &str,
    line_starts: &[usize],
    stmt_start: usize,
    stmt_end: usize,
    body_open: Option<usize>,
    type_name: &str,
    type_kind: &str,
    methods: &mut Vec<MethodSummary>,
) -> bool {
    let header = &masked_str[stmt_start..stmt_end];
    let trimmed = header.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Reject nested type declarations (`class Foo`, `interface Bar`, `enum Baz`, `record Qux`).
    for kw in ["class ", "interface ", "enum ", "record ", "@interface "] {
        if trimmed.contains(kw) {
            // Check that keyword isn't inside a method param list (appears before first `(`).
            let before_paren = trimmed.split('(').next().unwrap_or(trimmed);
            if before_paren.contains(kw) {
                return false;
            }
        }
    }

    // Find the method parameter `(` — skip annotation `(...)` blocks like `@Qualifier("x")`.
    let bytes = header.as_bytes();
    let mut pos = 0usize;
    let mut open_paren_rel = None;
    while pos < bytes.len() {
        if bytes[pos] == b'@' {
            pos += 1;
            while pos < bytes.len() && (is_ident_byte(bytes[pos]) || bytes[pos] == b'.') {
                pos += 1;
            }
            pos = skip_ws_fwd(bytes, pos);
            if bytes.get(pos) == Some(&b'(') {
                if let Some(close) = find_matching_paren(bytes, pos, 2048) {
                    pos = close + 1;
                    continue;
                }
            }
            continue;
        }
        if bytes[pos] == b'=' {
            // Field initializer with a call `Foo x = makeFoo();` — NOT a Java method declaration!
            // (Kotlin expression-body `fun foo() = bar()` has `(` BEFORE `=`).
            return false;
        }
        if bytes[pos] == b'(' {
            open_paren_rel = Some(pos);
            break;
        }
        pos += 1;
    }
    let Some(open_rel) = open_paren_rel else {
        return false;
    };
    let Some(name_end_rel) = prev_non_ws(bytes, open_rel) else {
        return false;
    };
    if !is_ident_byte(bytes[name_end_rel]) {
        return false;
    }
    let name_bytes = word_ending_at(bytes, name_end_rel);
    let name_start_rel = name_end_rel + 1 - name_bytes.len();
    let abs_name_start = stmt_start + name_start_rel;
    let abs_name_end = stmt_start + name_end_rel + 1;
    if !is_java_method_declaration_at(masked, abs_name_start, abs_name_end, name_bytes) {
        return false;
    }

    let abs_open_paren = stmt_start + open_rel;
    let Some(abs_close_paren) = find_matching_paren(masked, abs_open_paren, 4096) else {
        return false;
    };
    let params_str = &masked_str[abs_open_paren + 1..abs_close_paren];
    let (min_arity, max_arity, params) = parse_method_params(params_str);

    let before_name = &header[..name_start_rel];
    let (visibility, _is_static) = parse_visibility_and_static(before_name, type_kind);
    let name = masked_str[abs_name_start..abs_name_end].to_string();

    // Return type: Java puts it before method name; Kotlin puts `: ReturnType` after `)`.
    let return_type = if name == type_name {
        Some(TypeRef::simple(type_name))
    } else if before_name.trim_end().ends_with("fun") {
        let after_paren = &masked_str[abs_close_paren + 1..stmt_end];
        after_paren
            .trim_start()
            .strip_prefix(':')
            .and_then(|r| parse_type_ref(r.split('=').next().unwrap_or(r)))
    } else {
        parse_type_ref(before_name)
    };

    let body_close_brace = body_open.and_then(|o| find_matching_brace(masked, o));
    methods.push(MethodSummary {
        name,
        line: line_number_at(line_starts, abs_name_start),
        offset: abs_name_start,
        return_type,
        visibility,
        min_arity,
        max_arity,
        params,
        body_open_brace: body_open,
        body_close_brace,
    });
    true
}

fn parse_jvm_file(rel_path: String, masked: &[u8]) -> ParsedJvmFile {
    let masked_str = std::str::from_utf8(masked).unwrap_or("");
    let imports = parse_imports(masked_str);
    let line_starts = build_line_starts(masked);

    // Find all type declarations (`class`, `interface`, `enum`, `record`, `@interface`, Kotlin `object`).
    let mut raw_types: Vec<(String, String, usize, Option<usize>, Option<usize>, Vec<String>)> =
        Vec::new();
    let len = masked.len();
    let mut i = 0usize;
    while i < len {
        if !is_ident_byte(masked[i]) && masked[i] != b'@' {
            i += 1;
            continue;
        }
        let start = i;
        if masked[i] == b'@' {
            i += 1;
        }
        while i < len && is_ident_byte(masked[i]) {
            i += 1;
        }
        let word = &masked[start..i];
        let is_kind = matches!(
            word,
            b"class" | b"interface" | b"enum" | b"record" | b"@interface" | b"object"
        );
        if !is_kind {
            continue;
        }
        // Reject `.class` (e.g. `Foo.class`) or `::class`.
        if let Some(prev) = prev_non_ws(masked, start) {
            if masked[prev] == b'.' || masked[prev] == b':' {
                continue;
            }
        }
        // Skip Kotlin `enum class` duplicate on `enum` (let `class` pick it up, or merge).
        let mut after_kw = skip_ws_fwd(masked, i);
        let mut kind_str = std::str::from_utf8(word).unwrap_or("class").to_string();
        if word == b"enum" && word_starting_at(masked, after_kw) == b"class" {
            after_kw = skip_ws_fwd(masked, after_kw + 5);
            kind_str = "enum".to_string();
            i = after_kw;
        }
        let name_bytes = word_starting_at(masked, after_kw);
        let Ok(name_str) = std::str::from_utf8(name_bytes) else {
            continue;
        };
        if !is_type_name(name_str) {
            continue;
        }
        let after_name = after_kw + name_bytes.len();
        // Find opening `{` of type body (skipping generics / record params / extends / implements).
        let mut scan = after_name;
        let mut paren = 0i32;
        let mut angle = 0i32;
        let mut open_brace = None;
        while scan < len && scan < after_name + 2048 {
            match masked[scan] {
                b'(' => paren += 1,
                b')' => paren = (paren - 1).max(0),
                b'<' => angle += 1,
                b'>' => angle = (angle - 1).max(0),
                b'{' if paren == 0 && angle == 0 => {
                    open_brace = Some(scan);
                    break;
                }
                b';' if paren == 0 && angle == 0 => break,
                _ => {}
            }
            scan += 1;
        }
        let close_brace = open_brace.and_then(|o| find_matching_brace(masked, o));
        let header_end = open_brace.unwrap_or(scan);
        let supertypes = parse_supertypes(&masked_str[after_name..header_end]);
        raw_types.push((
            name_str.to_string(),
            kind_str,
            start,
            open_brace,
            close_brace,
            supertypes,
        ));
        i = after_name;
    }

    let mut types = Vec::with_capacity(raw_types.len());
    for (name, kind, _decl_offset, open_brace, close_brace, supertypes) in &raw_types {
        let (fields, methods) = match (open_brace, close_brace) {
            (Some(o), Some(c)) => {
                parse_type_members(masked, masked_str, &line_starts, *o, *c, name, kind)
            }
            _ => (HashMap::new(), Vec::new()),
        };

        types.push(TypeSummary {
            name: name.clone(),
            open_brace: *open_brace,
            close_brace: *close_brace,
            supertypes: supertypes.clone(),
            fields,
            methods,
        });
    }

    ParsedJvmFile {
        rel_path,
        imports,
        types,
    }
}

// ---------------------------------------------------------------------------
// Workspace JVM Type Index (parallel build + LRU cache with TTL & invalidation)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct IndexedType {
    id: TypeId,
    rel_path: String,
    supertypes: Vec<TypeId>,
    fields: HashMap<String, FieldSummary>,
    methods: Vec<IndexedMethod>,
}

#[derive(Debug, Clone)]
struct IndexedMethod {
    name: String,
    line: usize,
    offset: usize,
    return_type: Option<TypeRef>,
    min_arity: usize,
    max_arity: usize,
}

#[derive(Debug, Clone, Default)]
struct JvmTypeIndex {
    /// All indexed types by simple name -> list of indices into `types`
    by_name: HashMap<String, Vec<usize>>,
    /// Exact `(package, name)` -> list of indices (handles multi-repo workspaces with duplicate FQN)
    by_id: HashMap<TypeId, Vec<usize>>,
    /// Supertype `TypeId` -> list of direct subtype indices into `types`
    subtypes_by_id: HashMap<TypeId, Vec<usize>>,
    /// Supertype simple name -> list of direct subtype indices (fallback when package unknown)
    subtypes_by_name: HashMap<String, Vec<usize>>,
    types: Vec<IndexedType>,
}

impl JvmTypeIndex {
    fn from_files(files: Vec<ParsedJvmFile>) -> Self {
        // Pass 1: collect all declared TypeIds so supertype references can resolve same-package / imported packages.
        let mut known_by_name: HashMap<String, Vec<Option<String>>> = HashMap::new();
        for file in &files {
            for ty in &file.types {
                known_by_name
                    .entry(ty.name.clone())
                    .or_default()
                    .push(file.imports.package.clone());
            }
        }

        let mut index = JvmTypeIndex::default();
        for file in files {
            for ty in file.types {
                let ty_id = TypeId {
                    package: file.imports.package.clone(),
                    name: ty.name.clone(),
                };
                let supertypes: Vec<TypeId> = ty
                    .supertypes
                    .iter()
                    .map(|sup_name| {
                        let pkg = resolve_type_pkg_in_file(
                            sup_name,
                            &file.imports,
                            &known_by_name,
                        );
                        TypeId {
                            package: pkg,
                            name: sup_name.clone(),
                        }
                    })
                    .collect();

                let idx = index.types.len();
                index.by_name.entry(ty.name.clone()).or_default().push(idx);
                index.by_id.entry(ty_id.clone()).or_default().push(idx);
                for sup in &supertypes {
                    index
                        .subtypes_by_id
                        .entry(sup.clone())
                        .or_default()
                        .push(idx);
                    index
                        .subtypes_by_name
                        .entry(sup.name.clone())
                        .or_default()
                        .push(idx);
                }

                let methods = ty
                    .methods
                    .into_iter()
                    .map(|m| IndexedMethod {
                        name: m.name,
                        line: m.line,
                        offset: m.offset,
                        return_type: m.return_type,
                        min_arity: m.min_arity,
                        max_arity: m.max_arity,
                    })
                    .collect();

                index.types.push(IndexedType {
                    id: ty_id,
                    rel_path: file.rel_path.clone(),
                    supertypes,
                    fields: ty.fields,
                    methods,
                });
            }
        }
        index
    }

    fn find_types(&self, name: &str, package: Option<&str>) -> Vec<&IndexedType> {
        if let Some(pkg) = package {
            let exact_id = TypeId {
                package: Some(pkg.to_string()),
                name: name.to_string(),
            };
            if let Some(indices) = self.by_id.get(&exact_id) {
                return indices.iter().map(|&i| &self.types[i]).collect();
            }
        }
        // Only fall back to by_name when package is unknown or not indexed locally.
        if let Some(indices) = self.by_name.get(name) {
            if let Some(pkg) = package {
                let matching: Vec<&IndexedType> = indices
                    .iter()
                    .map(|&i| &self.types[i])
                    .filter(|t| t.id.package.as_deref() == Some(pkg))
                    .collect();
                if !matching.is_empty() {
                    return matching;
                }
                return Vec::new();
            }
            return indices.iter().map(|&i| &self.types[i]).collect();
        }
        Vec::new()
    }

    /// Look up the nearest declaration. Fields hide inherited names instead of overriding them.
    fn field_declarations(&self, name: &str, package: Option<&str>, field: &str)
        -> Vec<(&IndexedType, &FieldSummary)>
    {
        let mut visited = HashSet::new();
        let mut level = self.find_types(name, package);
        while !level.is_empty() {
            let mut found = Vec::new();
            let mut next = Vec::new();
            for ty in level {
                if !visited.insert((&ty.rel_path, &ty.id)) {
                    continue;
                }
                if let Some(decl) = ty.fields.get(field) {
                    found.push((ty, decl));
                } else {
                    for sup in &ty.supertypes {
                        next.extend(self.find_types(&sup.name, sup.package.as_deref()));
                    }
                }
            }
            if !found.is_empty() {
                return found;
            }
            level = next;
        }
        Vec::new()
    }

    fn lookup_field(&self, type_name: &str, package: Option<&str>, field_name: &str) -> Option<(TypeRef, Option<String>)> {
        self.field_declarations(type_name, package, field_name).first()
            .map(|(ty, field)| (field.ty.clone(), ty.id.package.clone()))
    }

    /// Resolve a method's return type on `type_name` or any of its transitive supertypes.
    fn lookup_method_return(
        &self,
        type_name: &str,
        package: Option<&str>,
        method_name: &str,
        arg_count: Option<usize>,
    ) -> Option<(TypeRef, Option<String>)> {
        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        for ty in self.find_types(type_name, package) {
            queue.push_back(ty);
        }
        let mut fallback: Option<(TypeRef, Option<String>)> = None;
        while let Some(ty) = queue.pop_front() {
            if !visited.insert(ty.id.clone()) {
                continue;
            }
            for m in &ty.methods {
                if m.name != method_name {
                    continue;
                }
                let Some(ref ret) = m.return_type else {
                    continue;
                };
                if arg_count.is_none_or(|c| c >= m.min_arity && c <= m.max_arity) {
                    return Some((ret.clone(), ty.id.package.clone()));
                }
                if fallback.is_none() {
                    fallback = Some((ret.clone(), ty.id.package.clone()));
                }
            }
            for sup in &ty.supertypes {
                for next in self.find_types(&sup.name, sup.package.as_deref()) {
                    queue.push_back(next);
                }
            }
        }
        fallback
    }

    /// Collect all transitive supertypes of `(type_name, package)`.
    fn collect_supertypes(&self, type_name: &str, package: Option<&str>) -> Vec<TypeId> {
        let mut visited = HashSet::new();
        let mut result = Vec::new();
        let mut queue = VecDeque::new();
        for ty in self.find_types(type_name, package) {
            for sup in &ty.supertypes {
                queue.push_back(sup.clone());
            }
        }
        while let Some(sup) = queue.pop_front() {
            if !visited.insert(sup.clone()) {
                continue;
            }
            result.push(sup.clone());
            for next_ty in self.find_types(&sup.name, sup.package.as_deref()) {
                for next_sup in &next_ty.supertypes {
                    queue.push_back(next_sup.clone());
                }
            }
        }
        result
    }

    /// Collect all transitive subtypes of `(type_name, package)`.
    fn collect_subtypes(&self, type_name: &str, package: Option<&str>) -> Vec<TypeId> {
        let mut visited = HashSet::new();
        let mut result = Vec::new();
        let mut queue = VecDeque::new();
        queue.push_back(TypeId {
            package: package.map(String::from),
            name: type_name.to_string(),
        });
        while let Some(cur) = queue.pop_front() {
            let candidates: Vec<usize> = if let Some(indices) = self.subtypes_by_id.get(&cur) {
                indices.clone()
            } else if cur.package.is_none() {
                self.subtypes_by_name
                    .get(&cur.name)
                    .cloned()
                    .unwrap_or_default()
            } else {
                // Also match subtypes whose supertype package was unresolved (`package: None`)
                let unresolved_key = TypeId {
                    package: None,
                    name: cur.name.clone(),
                };
                self.subtypes_by_id
                    .get(&unresolved_key)
                    .cloned()
                    .unwrap_or_default()
            };
            for idx in candidates {
                let sub = &self.types[idx];
                if visited.insert(sub.id.clone()) {
                    result.push(sub.id.clone());
                    queue.push_back(sub.id.clone());
                }
            }
        }
        result
    }

    fn type_declares_method(
        &self,
        type_id: &TypeId,
        symbol: &str,
        min_arity: Option<usize>,
        max_arity: Option<usize>,
    ) -> bool {
        for ty in self.find_types(&type_id.name, type_id.package.as_deref()) {
            for m in &ty.methods {
                if m.name != symbol {
                    continue;
                }
                match (min_arity, max_arity) {
                    (Some(lo), Some(hi)) => {
                        if m.min_arity <= hi && lo <= m.max_arity {
                            return true;
                        }
                    }
                    _ => return true,
                }
            }
        }
        false
    }

    /// Build the exact compatible type family for `target_type` + `symbol`:
    /// - `target_type` itself
    /// - all transitive subtypes of `target_type` (which inherit or override `symbol`)
    /// - all transitive supertypes of `target_type` that declare a compatible `symbol` (polymorphic dispatch!)
    fn compatible_family(
        &self,
        target_name: &str,
        target_pkg: Option<&str>,
        symbol: &str,
        min_arity: Option<usize>,
        max_arity: Option<usize>,
    ) -> CompatibleFamily {
        let mut members = HashSet::new();
        members.insert(TypeId {
            package: target_pkg.map(String::from),
            name: target_name.to_string(),
        });

        for sub in self.collect_subtypes(target_name, target_pkg) {
            members.insert(sub);
        }
        for sup in self.collect_supertypes(target_name, target_pkg) {
            if self.type_declares_method(&sup, symbol, min_arity, max_arity) {
                members.insert(sup);
            }
        }
        CompatibleFamily { members }
    }
}

fn resolve_type_pkg_in_file(
    type_name: &str,
    imports: &FileImports,
    known_by_name: &HashMap<String, Vec<Option<String>>>,
) -> Option<String> {
    if let Some(pkg) = imports.explicit_types.get(type_name) {
        return Some(pkg.clone());
    }
    if let Some(pkgs) = known_by_name.get(type_name) {
        if let Some(ref cur_pkg) = imports.package {
            if pkgs.iter().any(|p| p.as_deref() == Some(cur_pkg.as_str())) {
                return Some(cur_pkg.clone());
            }
        }
        for wc in &imports.wildcard_packages {
            if pkgs.iter().any(|p| p.as_deref() == Some(wc.as_str())) {
                return Some(wc.clone());
            }
        }
        if pkgs.len() == 1 {
            return pkgs[0].clone();
        }
    }
    None
}

#[derive(Debug, Clone)]
struct CompatibleFamily {
    members: HashSet<TypeId>,
}

impl CompatibleFamily {
    /// Check whether a resolved `(name, package_opt)` matches any member of this family.
    /// Enforces package isolation when both packages are known!
    fn matches(&self, name: &str, resolved_pkg: Option<&str>, file_imports: &FileImports) -> bool {
        let mut any_name_hit = false;
        for member in &self.members {
            if member.name != name {
                continue;
            }
            any_name_hit = true;
            match (&member.package, resolved_pkg) {
                (Some(mp), Some(rp)) => {
                    if mp == rp {
                        return true;
                    }
                }
                (Some(mp), None) => {
                    // Caller didn't have an explicit import: valid ONLY if same package or wildcard-imported!
                    if file_imports.package.as_deref() == Some(mp.as_str())
                        || file_imports.wildcard_packages.iter().any(|w| w == mp)
                    {
                        return true;
                    }
                    // Also allow if file has no package declaration at all (e.g., snippet / default package).
                    if file_imports.package.is_none() {
                        return true;
                    }
                }
                (None, _) => return true,
            }
        }
        let _ = any_name_hit;
        false
    }

    fn matches_static_import(&self, symbol: &str, imports: &FileImports) -> bool {
        if let Some((owner, pkg)) = imports.static_members.get(symbol) {
            if self.matches(owner, Some(pkg.as_str()), imports) {
                return true;
            }
        }
        for (owner, pkg) in &imports.static_wildcards {
            if self.matches(owner, Some(pkg.as_str()), imports) {
                return true;
            }
        }
        false
    }

    /// True if the file imports, shares a package with, or mentions any type in this family.
    fn file_has_access(&self, masked: &[u8], imports: &FileImports) -> bool {
        for member in &self.members {
            if !imports.references_package_or_type(member) {
                continue;
            }
            if contains_whole_word(masked, member.name.as_bytes())
                || imports.package.as_deref() == member.package.as_deref()
                    && member.package.is_some()
            {
                return true;
            }
        }
        false
    }
}

struct CachedWorkspaceIndex {
    canon_cwd: PathBuf,
    built_at: Instant,
    index: Arc<JvmTypeIndex>,
}

static WORKSPACE_INDEX_CACHE: OnceLock<Mutex<Vec<CachedWorkspaceIndex>>> = OnceLock::new();

fn index_cache() -> &'static Mutex<Vec<CachedWorkspaceIndex>> {
    WORKSPACE_INDEX_CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn affects_jvm_index(rel_path: &str) -> bool {
    let normalized = rel_path.replace('\\', "/");
    let name = normalized.rsplit('/').next().unwrap_or(&normalized);
    if matches!(
        name,
        "pom.xml"
            | "build.gradle"
            | "build.gradle.kts"
            | "settings.gradle"
            | "settings.gradle.kts"
            | "gradle.properties"
            | "libs.versions.toml"
    ) {
        return true;
    }
    name.rsplit_once('.')
        .map(|(_, ext)| {
            ext.eq_ignore_ascii_case("java")
                || ext.eq_ignore_ascii_case("kt")
                || ext.eq_ignore_ascii_case("kts")
        })
        .unwrap_or(false)
}

pub(crate) fn invalidate_workspace_file(canon_cwd: &Path, rel_path: &str) {
    if !affects_jvm_index(rel_path) {
        return;
    }
    if let Ok(mut guard) = index_cache().lock() {
        guard.retain(|entry| entry.canon_cwd != canon_cwd);
    }
}

fn lookup_cached_jvm_index(canon_cwd: &Path) -> Option<Arc<JvmTypeIndex>> {
    if let Ok(mut guard) = index_cache().lock() {
        if let Some(pos) = guard.iter().position(|e| e.canon_cwd == canon_cwd) {
            if guard[pos].built_at.elapsed() < INDEX_TTL {
                let entry = guard.remove(pos);
                let cloned = entry.index.clone();
                guard.push(entry);
                return Some(cloned);
            } else {
                guard.remove(pos);
            }
        }
    }
    None
}

fn get_or_build_jvm_index(canon_cwd: &Path) -> Arc<JvmTypeIndex> {
    if let Some(cached) = lookup_cached_jvm_index(canon_cwd) {
        return cached;
    }
    // Coalesce concurrent cold/stale builds so only one full walk runs per miss.
    static BUILD_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let build_lock = BUILD_LOCK.get_or_init(|| Mutex::new(()));
    let _build_guard = build_lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(cached) = lookup_cached_jvm_index(canon_cwd) {
        return cached;
    }

    let parsed_files: Mutex<Vec<ParsedJvmFile>> = Mutex::new(Vec::new());
    let file_count = std::sync::atomic::AtomicUsize::new(0);

    let walker = ignore::WalkBuilder::new(canon_cwd)
        .standard_filters(true)
        .hidden(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target" | ".idea" | "dist" | "build" | ".gradle")
                )
        })
        .build_parallel();

    walker.run(|| {
        let parsed_files = &parsed_files;
        let file_count = &file_count;
        Box::new(move |entry| {
            if file_count.load(std::sync::atomic::Ordering::Relaxed) >= MAX_INDEXED_FILES {
                return ignore::WalkState::Quit;
            }
            let Ok(dir_entry) = entry else {
                return ignore::WalkState::Continue;
            };
            if dir_entry.depth() == 0 {
                return ignore::WalkState::Continue;
            }
            let Some(ft) = dir_entry.file_type() else {
                return ignore::WalkState::Continue;
            };
            if !ft.is_file() || ft.is_symlink() {
                return ignore::WalkState::Continue;
            }
            let path = dir_entry.path();
            let is_jvm = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("java") || e.eq_ignore_ascii_case("kt") || e.eq_ignore_ascii_case("kts"));
            if !is_jvm {
                return ignore::WalkState::Continue;
            }
            let Ok(meta) = fs::metadata(path) else {
                return ignore::WalkState::Continue;
            };
            if meta.len() == 0 || meta.len() > MAX_TEXT_BYTES as u64 {
                return ignore::WalkState::Continue;
            }
            let Ok(bytes) = fs::read(path) else {
                return ignore::WalkState::Continue;
            };
            let check_len = bytes.len().min(BINARY_CHECK_BYTES);
            if bytes[..check_len].contains(&0) || std::str::from_utf8(&bytes).is_err() {
                return ignore::WalkState::Continue;
            }
            let Ok(rel) = path.strip_prefix(canon_cwd) else {
                return ignore::WalkState::Continue;
            };
            file_count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let masked = mask_java_like_source(&bytes);
            let parsed = parse_jvm_file(to_posix_rel(rel), &masked);
            if !parsed.types.is_empty() {
                if let Ok(mut guard) = parsed_files.lock() {
                    guard.push(parsed);
                }
            }
            ignore::WalkState::Continue
        })
    });

    let files = parsed_files
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let index = Arc::new(JvmTypeIndex::from_files(files));

    if let Ok(mut guard) = index_cache().lock() {
        guard.retain(|e| e.canon_cwd != canon_cwd);
        guard.push(CachedWorkspaceIndex {
            canon_cwd: canon_cwd.to_path_buf(),
            built_at: Instant::now(),
            index: index.clone(),
        });
        while guard.len() > MAX_CACHED_WORKSPACES {
            guard.remove(0);
        }
    }
    index
}

// ---------------------------------------------------------------------------
// Lexical Block-Scoped Variable & Chained Receiver Type Resolution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ResolvedType {
    type_ref: TypeRef,
    package: Option<String>,
}

/// Resolve a generic container method call like `map.get(k)` -> `V` or `list.get(0)` / `opt.orElse(...)` -> `T`.
fn unwrap_generic_container_call(recv: &TypeRef, method: &str) -> Option<TypeRef> {
    let base = recv.name.as_str();
    match (base, method) {
        ("Map" | "HashMap" | "LinkedHashMap" | "TreeMap" | "ConcurrentHashMap" | "ConcurrentMap" | "NavigableMap" | "SortedMap", "get" | "getOrDefault" | "remove" | "putIfAbsent") => {
            recv.generic_args.get(1).map(TypeRef::simple)
        }
        (
            "List" | "ArrayList" | "LinkedList" | "Set" | "Collection" | "Iterable" | "Queue" | "Deque"
            | "Optional" | "Stream" | "Supplier" | "Provider" | "ObjectProvider"
            | "Future" | "CompletableFuture" | "AtomicReference" | "ThreadLocal" | "Iterator",
            "get" | "getFirst" | "getLast" | "first" | "last" | "orElse" | "orElseGet" | "orElseThrow"
            | "next" | "peek" | "poll" | "join" | "findFirst" | "findAny" | "getIfAvailable" | "getObject",
        ) => recv.generic_args.first().map(TypeRef::simple),
        _ => None,
    }
}

/// Extract lexical block-scoped local variable declarations visible at `pos` inside a method body.
fn collect_scoped_locals(
    masked: &[u8],
    masked_str: &str,
    body_open: usize,
    pos: usize,
) -> Vec<(String, String, Option<String>)> {
    // Returns `(var_name, declared_type_or_var, rhs_expr_if_var)` in declaration order for active scopes only.
    let mut scope_stack: Vec<Vec<(String, String, Option<String>)>> = vec![Vec::new()];
    let end = pos.min(masked.len());
    if body_open + 1 >= end {
        return Vec::new();
    }

    let mut stmt_start = body_open + 1;
    let mut i = body_open + 1;

    while i < end {
        let b = masked[i];
        match b {
            b'{' => {
                // Before pushing scope, inspect any `for (...)`, `catch (...)`, `try (...)`, `if (... instanceof T x)` header.
                let header = &masked_str[stmt_start..i];
                scope_stack.push(Vec::new());
                if let Some(top) = scope_stack.last_mut() {
                    extract_header_bindings(header, top);
                }
                stmt_start = i + 1;
            }
            b'}' => {
                if scope_stack.len() > 1 {
                    scope_stack.pop();
                }
                stmt_start = i + 1;
            }
            b';' => {
                let stmt = &masked_str[stmt_start..i];
                if let Some(top) = scope_stack.last_mut() {
                    extract_local_var_stmt(stmt, top);
                }
                stmt_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }

    // Also inspect an incomplete statement right before `pos` (e.g. `if (x instanceof ArchiveService s && s.preCheck(...))`)
    if stmt_start < end {
        let tail = &masked_str[stmt_start..end];
        if let Some(top) = scope_stack.last_mut() {
            extract_header_bindings(tail, top);
        }
    }

    let mut out = Vec::new();
    for scope in scope_stack {
        out.extend(scope);
    }
    out
}

fn extract_header_bindings(header: &str, out: &mut Vec<(String, String, Option<String>)>) {
    // Look for `(...)` in `for (Type x : col)`, `catch (Type e)`, `try (Type r = ...)`, `instanceof Type x`
    let bytes = header.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'(' {
            if let Some(close) = find_matching_paren(bytes, i, 2048) {
                let inner = &header[i + 1..close];
                // Enhanced for-loop: `Type x : collection`
                if let Some((lhs, _)) = inner.split_once(':') {
                    extract_local_var_stmt(lhs, out);
                } else {
                    for part in split_top_level(inner, ';') {
                        extract_local_var_stmt(part, out);
                    }
                }
                // Pattern matching `instanceof Type varName`
                extract_instanceof_bindings(inner, out);
                i = close + 1;
                continue;
            }
        }
        i += 1;
    }
    extract_instanceof_bindings(header, out);
}

fn extract_instanceof_bindings(text: &str, out: &mut Vec<(String, String, Option<String>)>) {
    let mut rem = text;
    while let Some(pos) = rem.find("instanceof") {
        let after = &rem[pos + "instanceof".len()..];
        let trimmed = after.trim_start();
        let tokens: Vec<&str> = trimmed
            .split(|c: char| c.is_ascii_whitespace() || matches!(c, ')' | '&' | '|' | ';'))
            .filter(|t| !t.is_empty())
            .take(3)
            .collect();
        if tokens.len() >= 2 {
            let (ty_tok, var_tok) = if tokens[0] == "final" && tokens.len() >= 3 {
                (tokens[1], tokens[2])
            } else {
                (tokens[0], tokens[1])
            };
            if parse_type_ref(ty_tok).is_some() && is_java_identifier(var_tok) && !is_type_name(var_tok) {
                out.push((var_tok.to_string(), ty_tok.to_string(), None));
            }
        }
        rem = after;
    }
}

fn extract_local_var_stmt(stmt: &str, out: &mut Vec<(String, String, Option<String>)>) {
    let trimmed = stmt.trim();
    if trimmed.is_empty() {
        return;
    }
    // Strip leading `final`, annotations, Kotlin `val`/`var`.
    let raw_is_var = trimmed.starts_with("var ")
        || trimmed.starts_with("final var ")
        || trimmed.starts_with("val ");
    let stripped = strip_annotations_and_modifiers(trimmed);
    if stripped.is_empty() {
        return;
    }

    // Kotlin typed local: `val/var name: Type = ...`
    if let Some((lhs, rhs)) = stripped.split_once(':') {
        let name = lhs.trim();
        if is_java_identifier(name) && !name.contains(' ') {
            let ty_str = rhs.split('=').next().unwrap_or(rhs).trim();
            if parse_type_ref(ty_str).is_some() {
                out.push((name.to_string(), ty_str.to_string(), None));
                return;
            }
        }
    }

    // `var name = rhs` or Kotlin `val/var name = rhs`
    if raw_is_var {
        if let Some((lhs, rhs)) = stripped.split_once('=') {
            let name = lhs.trim();
            if is_java_identifier(name) {
                out.push((name.to_string(), "var".to_string(), Some(rhs.trim().to_string())));
                return;
            }
        }
    }

    // Standard Java local declaration: `Type<A, B> name [= init][, name2 [= init2]]`
    let declarators = split_top_level(stripped, ',');
    if declarators.is_empty() {
        return;
    }
    let first_lhs = declarators[0].split('=').next().unwrap_or("").trim();
    if first_lhs.contains('(') || first_lhs.contains('{') {
        return;
    }
    let bytes = first_lhs.as_bytes();
    let Some(last) = prev_non_ws(bytes, bytes.len()) else {
        return;
    };
    if !is_ident_byte(bytes[last]) {
        return;
    }
    let name_bytes = word_ending_at(bytes, last);
    let name_start = last + 1 - name_bytes.len();
    let first_name = &first_lhs[name_start..=last];
    let type_part = first_lhs[..name_start].trim();
    if !is_java_identifier(first_name) || type_part.is_empty() {
        return;
    }
    if parse_type_ref(type_part).is_none() {
        return;
    }
    out.push((first_name.to_string(), type_part.to_string(), None));
    for extra in declarators.iter().skip(1) {
        let extra_lhs = extra.split('=').next().unwrap_or("").trim();
        if is_java_identifier(extra_lhs) {
            out.push((extra_lhs.to_string(), type_part.to_string(), None));
        }
    }
}

fn resolve_type_ref_package(
    tr: &TypeRef,
    imports: &FileImports,
    index: &JvmTypeIndex,
) -> Option<String> {
    if let Some(pkg) = imports.resolve_type_package(&tr.name) {
        return Some(pkg);
    }
    if let Some(ref outer) = tr.outer {
        if let Some(pkg) = imports.resolve_type_package(outer) {
            return Some(pkg);
        }
    }
    if let Some(ref cur_pkg) = imports.package {
        if !index.find_types(&tr.name, Some(cur_pkg)).is_empty() {
            return Some(cur_pkg.clone());
        }
    }
    for wc in &imports.wildcard_packages {
        if !index.find_types(&tr.name, Some(wc)).is_empty() {
            return Some(wc.clone());
        }
    }
    let all = index.find_types(&tr.name, None);
    if all.len() == 1 {
        return all[0].id.package.clone();
    }
    None
}

fn resolve_variable_in_scope(
    var_name: &str,
    parsed: &ParsedJvmFile,
    masked: &[u8],
    masked_str: &str,
    pos: usize,
    index: &JvmTypeIndex,
    depth: usize,
) -> Option<ResolvedType> {
    if depth > 4 {
        return None;
    }
    let enclosing_types = parsed.enclosing_types_at(pos);

    if var_name == "this" {
        let ty = enclosing_types.first()?;
        return Some(ResolvedType {
            type_ref: TypeRef::simple(&ty.name),
            package: parsed.imports.package.clone(),
        });
    }
    if var_name == "super" {
        let ty = enclosing_types.first()?;
        let sup_name = ty.supertypes.first()?;
        let tr = TypeRef::simple(sup_name);
        let pkg = resolve_type_ref_package(&tr, &parsed.imports, index);
        return Some(ResolvedType {
            type_ref: tr,
            package: pkg,
        });
    }

    // 1. Lexical local variables inside enclosing method (last visible binding wins!)
    if let Some((_, method)) = parsed.enclosing_method_at(pos) {
        if let Some(body_open) = method.body_open_brace {
            let locals = collect_scoped_locals(masked, masked_str, body_open, pos);
            for (name, ty_str, rhs_opt) in locals.into_iter().rev() {
                if name != var_name {
                    continue;
                }
                if ty_str == "var" {
                    if let Some(rhs) = rhs_opt {
                        if let Some(resolved) = resolve_expression_type(
                            &rhs,
                            parsed,
                            masked,
                            masked_str,
                            pos,
                            index,
                            depth + 1,
                        ) {
                            return Some(resolved);
                        }
                    }
                    continue;
                }
                if let Some(tr) = parse_type_ref(&ty_str) {
                    let pkg = resolve_type_ref_package(&tr, &parsed.imports, index);
                    return Some(ResolvedType {
                        type_ref: tr,
                        package: pkg,
                    });
                }
            }
        }
        // 2. Enclosing method parameters
        for (pname, tr) in &method.params {
            if pname == var_name {
                let pkg = resolve_type_ref_package(tr, &parsed.imports, index);
                return Some(ResolvedType {
                    type_ref: tr.clone(),
                    package: pkg,
                });
            }
        }
    }

    // 3. Enclosing class fields, then inherited fields from superclasses, then outer class fields
    for ty in &enclosing_types {
        if let Some(field) = ty.fields.get(var_name) {
            let tr = &field.ty;
            let pkg = resolve_type_ref_package(tr, &parsed.imports, index);
            return Some(ResolvedType {
                type_ref: tr.clone(),
                package: pkg,
            });
        }
        // Inherited superclass fields
        if let Some((tr, decl_pkg)) =
            index.lookup_field(&ty.name, parsed.imports.package.as_deref(), var_name)
        {
            let pkg = resolve_type_ref_package(&tr, &parsed.imports, index).or(decl_pkg);
            return Some(ResolvedType {
                type_ref: tr,
                package: pkg,
            });
        }
    }

    None
}

/// Split an expression into top-level `.` segments (respecting `()`, `<>`, `[]`, `{}`).
fn split_dot_chain(expr: &str) -> Vec<&str> {
    split_top_level(expr.trim(), '.')
        .into_iter()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

/// Parse a chain segment like `select(a, b)` -> `(name, Some(arg_count))`, or `field` -> `(name, None)`.
fn parse_chain_segment(seg: &str) -> (&str, Option<usize>) {
    let s = seg.trim();
    if let Some(open) = s.find('(') {
        let name = s[..open].trim();
        let count = count_call_args(s.as_bytes(), open);
        (name, count)
    } else {
        (s, None)
    }
}

/// Strip surrounding balanced parentheses `((expr))` -> `expr`.
fn strip_outer_parens(mut s: &str) -> &str {
    loop {
        s = s.trim();
        if s.starts_with('(') && s.ends_with(')') {
            if find_matching_paren(s.as_bytes(), 0, s.len()) == Some(s.len() - 1) {
                s = &s[1..s.len() - 1];
                continue;
            }
        }
        return s;
    }
}

/// Resolve the type of a Java/Kotlin receiver expression (supports variables, `this.f`, `new T()`,
/// casts `((T) x)`, static calls, local calls, chained calls `a.b().c()`, and generic container `.get()`).
fn resolve_expression_type(
    raw_expr: &str,
    parsed: &ParsedJvmFile,
    masked: &[u8],
    masked_str: &str,
    pos: usize,
    index: &JvmTypeIndex,
    depth: usize,
) -> Option<ResolvedType> {
    if depth > 4 {
        return None;
    }
    let expr = strip_outer_parens(raw_expr.trim());
    if expr.is_empty() {
        return None;
    }

    // Cast expression: `(TypeName) expr`
    if expr.starts_with('(') {
        if let Some(close) = find_matching_paren(expr.as_bytes(), 0, 512) {
            let cast_inner = expr[1..close].trim();
            let rest = expr[close + 1..].trim();
            if !rest.is_empty() {
                if let Some(tr) = parse_type_ref(cast_inner) {
                    let pkg = resolve_type_ref_package(&tr, &parsed.imports, index);
                    return Some(ResolvedType {
                        type_ref: tr,
                        package: pkg,
                    });
                }
            }
        }
    }

    // `new TypeName<...>(...)` (without trailing `.chain`)
    if let Some(after_new) = expr.strip_prefix("new") {
        if after_new.starts_with(char::is_whitespace) {
            let rest = after_new.trim_start();
            // Find opening `(` of constructor
            if let Some(open) = rest.find('(') {
                if let Some(close) = find_matching_paren(rest.as_bytes(), open, 4096) {
                    let tr = parse_type_ref(&rest[..open])?;
                    let pkg = resolve_type_ref_package(&tr, &parsed.imports, index);
                    let cur = ResolvedType {
                        type_ref: tr,
                        package: pkg,
                    };
                    let after_ctor = rest[close + 1..].trim();
                    if let Some(chained) = after_ctor.strip_prefix('.') {
                        return apply_dot_chain(cur, chained, parsed, index);
                    }
                    return Some(cur);
                }
            }
        }
    }

    let segments = split_dot_chain(expr);
    if segments.is_empty() {
        return None;
    }

    // Resolve the head segment of the chain.
    let head_raw = strip_outer_parens(segments[0]);
    let mut current: ResolvedType = if head_raw.starts_with("new ") {
        resolve_expression_type(head_raw, parsed, masked, masked_str, pos, index, depth + 1)?
    } else if head_raw.starts_with('(') {
        resolve_expression_type(head_raw, parsed, masked, masked_str, pos, index, depth + 1)?
    } else {
        let (head_name, head_args) = parse_chain_segment(head_raw);
        if let Some(argc) = head_args {
            // Unqualified method call at start of chain: e.g. `get(key).preCheck(...)` or `getService().preCheck(...)`
            let mut found = None;
            for ty in parsed.enclosing_types_at(pos) {
                if let Some(m) = ty
                    .methods
                    .iter()
                    .find(|m| m.name == head_name && m.accepts_arity(argc))
                    .or_else(|| ty.methods.iter().find(|m| m.name == head_name))
                {
                    if let Some(ref ret) = m.return_type {
                        let pkg = resolve_type_ref_package(ret, &parsed.imports, index);
                        found = Some(ResolvedType {
                            type_ref: ret.clone(),
                            package: pkg,
                        });
                        break;
                    }
                }
                if let Some((ret, decl_pkg)) = index.lookup_method_return(
                    &ty.name,
                    parsed.imports.package.as_deref(),
                    head_name,
                    Some(argc),
                ) {
                    let pkg = resolve_type_ref_package(&ret, &parsed.imports, index).or(decl_pkg);
                    found = Some(ResolvedType {
                        type_ref: ret,
                        package: pkg,
                    });
                    break;
                }
            }
            // Also check static imports (`import static Foo.getService;`)
            if found.is_none() {
                if let Some((owner, pkg)) = parsed.imports.static_members.get(head_name) {
                    if let Some((ret, decl_pkg)) =
                        index.lookup_method_return(owner, Some(pkg.as_str()), head_name, Some(argc))
                    {
                        let rpkg = resolve_type_ref_package(&ret, &parsed.imports, index).or(decl_pkg);
                        found = Some(ResolvedType {
                            type_ref: ret,
                            package: rpkg,
                        });
                    }
                }
            }
            found?
        } else if let Some(var_resolved) =
            resolve_variable_in_scope(head_name, parsed, masked, masked_str, pos, index, depth + 1)
        {
            var_resolved
        } else if is_type_name(head_name) {
            let tr = TypeRef::simple(head_name);
            let pkg = resolve_type_ref_package(&tr, &parsed.imports, index);
            ResolvedType {
                type_ref: tr,
                package: pkg,
            }
        } else {
            return None;
        }
    };

    if segments.len() == 1 {
        return Some(current);
    }

    for seg in &segments[1..] {
        let (seg_name, seg_args) = parse_chain_segment(seg);
        if seg_name.is_empty() {
            return None;
        }
        if let Some(argc) = seg_args {
            if let Some(unwrapped) = unwrap_generic_container_call(&current.type_ref, seg_name) {
                let pkg = resolve_type_ref_package(&unwrapped, &parsed.imports, index);
                current = ResolvedType {
                    type_ref: unwrapped,
                    package: pkg,
                };
                continue;
            }
            let (ret, decl_pkg) = index.lookup_method_return(
                &current.type_ref.name,
                current.package.as_deref(),
                seg_name,
                Some(argc),
            )?;
            let pkg = resolve_type_ref_package(&ret, &parsed.imports, index).or(decl_pkg);
            current = ResolvedType {
                type_ref: ret,
                package: pkg,
            };
        } else {
            // Field access `a.field`
            let (field_tr, decl_pkg) = index.lookup_field(
                &current.type_ref.name,
                current.package.as_deref(),
                seg_name,
            )?;
            let pkg = resolve_type_ref_package(&field_tr, &parsed.imports, index).or(decl_pkg);
            current = ResolvedType {
                type_ref: field_tr,
                package: pkg,
            };
        }
    }

    Some(current)
}

fn apply_dot_chain(
    mut current: ResolvedType,
    chained: &str,
    parsed: &ParsedJvmFile,
    index: &JvmTypeIndex,
) -> Option<ResolvedType> {
    for seg in split_dot_chain(chained) {
        let (seg_name, seg_args) = parse_chain_segment(seg);
        if let Some(argc) = seg_args {
            if let Some(unwrapped) = unwrap_generic_container_call(&current.type_ref, seg_name) {
                let pkg = resolve_type_ref_package(&unwrapped, &parsed.imports, index);
                current = ResolvedType {
                    type_ref: unwrapped,
                    package: pkg,
                };
                continue;
            }
            let (ret, decl_pkg) = index.lookup_method_return(
                &current.type_ref.name,
                current.package.as_deref(),
                seg_name,
                Some(argc),
            )?;
            let pkg = resolve_type_ref_package(&ret, &parsed.imports, index).or(decl_pkg);
            current = ResolvedType {
                type_ref: ret,
                package: pkg,
            };
        } else {
            let (field_tr, decl_pkg) = index.lookup_field(
                &current.type_ref.name,
                current.package.as_deref(),
                seg_name,
            )?;
            let pkg = resolve_type_ref_package(&field_tr, &parsed.imports, index).or(decl_pkg);
            current = ResolvedType {
                type_ref: field_tr,
                package: pkg,
            };
        }
    }
    Some(current)
}

/// Extract the full receiver expression immediately before `.` or `::` at `sep_pos`.
fn extract_receiver_before(masked: &[u8], masked_str: &str, sep_pos: usize) -> Option<String> {
    let end = prev_non_ws(masked, sep_pos)?;
    let mut i = end;
    let mut paren = 0i32;
    let mut bracket = 0i32;
    let mut angle = 0i32;
    let mut start = end;

    loop {
        let b = masked[i];
        if paren > 0 {
            if b == b')' {
                paren += 1;
            } else if b == b'(' {
                paren -= 1;
            }
            start = i;
        } else if bracket > 0 {
            if b == b']' {
                bracket += 1;
            } else if b == b'[' {
                bracket -= 1;
            }
            start = i;
        } else if angle > 0 {
            if b == b'>' {
                angle += 1;
            } else if b == b'<' {
                angle -= 1;
            }
            start = i;
        } else {
            match b {
                b')' => {
                    paren = 1;
                    start = i;
                }
                b']' => {
                    bracket = 1;
                    start = i;
                }
                b'>' if i > 0 && masked[i - 1] != b'-' && masked[i - 1] != b'=' => {
                    angle = 1;
                    start = i;
                }
                b'.' => {
                    start = i;
                }
                b if is_ident_byte(b) => {
                    start = i;
                }
                b if b.is_ascii_whitespace() => {
                    // Allow whitespace around `.` or after `new`, stop otherwise.
                    if let Some(prev) = prev_non_ws(masked, i) {
                        let pb = masked[prev];
                        if pb == b'.' || (is_ident_byte(pb) && word_ending_at(masked, prev) == b"new") {
                            i = prev;
                            start = i;
                            continue;
                        }
                        // Also allow whitespace between cast `(Foo) expr` inside outer parens
                        if pb == b')' && masked[start] != b'.' {
                            break;
                        }
                    }
                    break;
                }
                _ => break,
            }
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }

    let slice = masked_str[start..=end].trim();
    if slice.is_empty() {
        None
    } else {
        Some(slice.to_string())
    }
}

// ---------------------------------------------------------------------------
// Strict Symbol Search (`usages` & `declarations`)
// ---------------------------------------------------------------------------

fn is_test_source_path(rel_path: &str) -> bool {
    let parts: Vec<&str> = rel_path.split('/').collect();
    if parts.len() > 1
        && parts[..parts.len() - 1].iter().any(|seg| {
            matches!(
                seg.to_ascii_lowercase().as_str(),
                "test" | "tests" | "__tests__" | "spec" | "specs" | "androidtest" | "testfixtures"
            )
        })
    {
        return true;
    }
    let name = parts.last().copied().unwrap_or("");
    name.ends_with("Test.java")
        || name.ends_with("Tests.java")
        || name.ends_with("IT.java")
        || name.ends_with("Test.kt")
        || name.ends_with("Tests.kt")
        || name.ends_with("Spec.kt")
}

fn common_dir_prefix_len(a: &str, b: &str) -> usize {
    let dir_a = a.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    let dir_b = b.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    dir_a
        .split('/')
        .zip(dir_b.split('/'))
        .take_while(|(x, y)| !x.is_empty() && x == y)
        .count()
}

fn build_line_preview(
    raw_line: &str,
    rel_byte_start: usize,
    sym_len: usize,
) -> (String, usize, usize) {
    let trimmed_start = raw_line.len() - raw_line.trim_start().len();
    let trimmed = raw_line.trim();
    let start_in_trimmed = rel_byte_start
        .saturating_sub(trimmed_start)
        .min(trimmed.len());
    let end_in_trimmed = (start_in_trimmed + sym_len).min(trimmed.len());

    const MAX_PREVIEW_CHARS: usize = 200;
    if trimmed.chars().count() <= MAX_PREVIEW_CHARS {
        let match_start = trimmed[..start_in_trimmed].encode_utf16().count();
        let match_end =
            match_start + trimmed[start_in_trimmed..end_in_trimmed].encode_utf16().count();
        return (trimmed.to_string(), match_start, match_end);
    }

    let mut byte_start = start_in_trimmed;
    let mut left_chars = 0usize;
    for (idx, _) in trimmed[..start_in_trimmed].char_indices().rev() {
        byte_start = idx;
        left_chars += 1;
        if left_chars >= 60 {
            break;
        }
    }
    let mut byte_end = end_in_trimmed;
    let mut right_chars = 0usize;
    for (idx, ch) in trimmed[end_in_trimmed..].char_indices() {
        byte_end = end_in_trimmed + idx + ch.len_utf8();
        right_chars += 1;
        if right_chars >= 120 {
            break;
        }
    }
    let prefix = if byte_start > 0 { "…" } else { "" };
    let suffix = if byte_end < trimmed.len() { "…" } else { "" };
    let snippet = format!("{prefix}{}{suffix}", &trimmed[byte_start..byte_end]);
    let match_start = prefix.encode_utf16().count()
        + trimmed[byte_start..start_in_trimmed].encode_utf16().count();
    let match_end =
        match_start + trimmed[start_in_trimmed..end_in_trimmed].encode_utf16().count();
    (snippet, match_start, match_end)
}

#[derive(Debug, Clone)]
struct TargetDeclMeta {
    owner_type: String,
    owner_package: Option<String>,
    visibility: Visibility,
    min_arity: Option<usize>,
    max_arity: Option<usize>,
}

fn read_source_file_on_disk(canon_cwd: &Path, rel_path: &str) -> Option<Vec<u8>> {
    if rel_path.starts_with("external:")
        || rel_path.starts_with("jdk:/")
        || rel_path.starts_with("jar:")
    {
        return None;
    }
    let full = canon_cwd.join(rel_path);
    let canon = fs::canonicalize(full).ok()?;
    if !canon.starts_with(canon_cwd) {
        return None;
    }
    let meta = fs::metadata(&canon).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_TEXT_BYTES as u64 {
        return None;
    }
    fs::read(&canon).ok()
}

fn resolve_target_decl_meta(
    canon_cwd: &Path,
    opts: &SearchSymbolOptions<'_>,
    norm_source_path: Option<&str>,
) -> Option<TargetDeclMeta> {
    let passed_owner = opts
        .owner_type
        .map(str::trim)
        .filter(|s| !s.is_empty() && is_java_identifier(s));
    let passed_pkg = opts
        .owner_package
        .map(|s| s.trim().replace('.', "/").trim_matches('/').to_string())
        .filter(|s| !s.is_empty());

    // Try reading live source file on disk to extract exact visibility, package, enclosing type, and varargs arity.
    if let Some(src_rel) = norm_source_path {
        if let Some(bytes) = read_source_file_on_disk(canon_cwd, src_rel) {
            let masked = mask_java_like_source(&bytes);
            let parsed = parse_jvm_file(src_rel.to_string(), &masked);
            let pkg = parsed.imports.package.clone().or_else(|| passed_pkg.clone());

            if opts.call_kind == Some("constant") {
                let owner = passed_owner?;
                let ty = parsed.types.iter().find(|ty| ty.name == owner)?;
                let field = ty.fields.get(opts.symbol)?;
                return Some(TargetDeclMeta {
                    owner_type: owner.to_owned(), owner_package: pkg, visibility: field.visibility,
                    min_arity: None, max_arity: None,
                });
            }
            if let Some(src_line) = opts.source_line {
                // Find the method declaration matching symbol & line (exact or ±1 line tolerance).
                for ty in &parsed.types {
                    if let Some(m) = ty
                        .methods
                        .iter()
                        .find(|m| m.name == opts.symbol && m.line == src_line)
                        .or_else(|| {
                            ty.methods.iter().find(|m| {
                                m.name == opts.symbol
                                    && m.line.abs_diff(src_line) <= 1
                                    && passed_owner.is_none_or(|o| o == ty.name)
                            })
                        })
                    {
                        return Some(TargetDeclMeta {
                            owner_type: ty.name.clone(),
                            owner_package: pkg,
                            visibility: m.visibility,
                            min_arity: Some(m.min_arity),
                            max_arity: Some(m.max_arity),
                        });
                    }
                }
            }
            if let Some(owner) = passed_owner {
                // Fallback: look up method on passed_owner in this file
                if let Some(ty) = parsed.types.iter().find(|t| t.name == owner) {
                    let matching_methods: Vec<&MethodSummary> =
                        ty.methods.iter().filter(|m| m.name == opts.symbol).collect();
                    if matching_methods.len() == 1 {
                        let m = matching_methods[0];
                        return Some(TargetDeclMeta {
                            owner_type: ty.name.clone(),
                            owner_package: pkg,
                            visibility: m.visibility,
                            min_arity: Some(m.min_arity),
                            max_arity: Some(m.max_arity),
                        });
                    }
                }
                return Some(TargetDeclMeta {
                    owner_type: owner.to_string(),
                    owner_package: pkg,
                    visibility: Visibility::Public,
                    min_arity: opts.arity,
                    max_arity: opts.arity,
                });
            }
        }
    }

    passed_owner.map(|owner| TargetDeclMeta {
        owner_type: owner.to_string(),
        owner_package: passed_pkg,
        visibility: Visibility::Public,
        min_arity: opts.arity,
        max_arity: opts.arity,
    })
}

struct RankedMatch {
    tier: u8,
    distance: usize,
    is_test: bool,
    prefix_overlap: usize,
    item: WorkspaceSymbolMatch,
}

fn imported_fields<'a>(
    index: &'a JvmTypeIndex, imports: &FileImports, symbol: &str,
) -> Vec<(&'a IndexedType, &'a FieldSummary)> {
    if let Some((ty, pkg)) = imports.static_members.get(symbol) {
        return index.field_declarations(ty, Some(pkg), symbol);
    }
    imports.static_wildcards.iter().flat_map(|(ty, pkg)| {
        index.field_declarations(ty, Some(pkg), symbol)
    }).collect()
}

fn constant_usage_matches(
    parsed: &ParsedJvmFile, masked: &[u8], text: &str, pos: usize,
    symbol: &str, target: &TargetDeclMeta, index: &JvmTypeIndex,
) -> bool {
    let matches = |fields: Vec<(&IndexedType, &FieldSummary)>| {
        fields.iter().any(|(ty, _)| ty.id.name == target.owner_type
            && ty.id.package == target.owner_package)
    };
    if let Some(dot) = prev_non_ws(masked, pos).filter(|&p| masked[p] == b'.') {
        let Some(expr) = extract_receiver_before(masked, text, dot) else { return false };
        if let Some((pkg, name)) = expr.rsplit_once('.') {
            if is_type_name(name) && pkg.split('.').all(is_java_identifier) {
                return matches(index.field_declarations(name, Some(&pkg.replace('.', "/")), symbol));
            }
        }
        let Some(resolved) = resolve_expression_type(&expr, parsed, masked, text, pos, index, 0)
            else { return false };
        return matches(index.field_declarations(&resolved.type_ref.name, resolved.package.as_deref(), symbol));
    }
    // Exclude declarations, parameters, and local variables shadowing an imported field.
    if let Some(prev) = prev_non_ws(masked, pos) {
        if is_ident_byte(masked[prev]) && !matches!(word_ending_at(masked, prev), b"return" | b"case" | b"yield" | b"throw") {
            return false;
        }
    }
    if let Some((_, method)) = parsed.enclosing_method_at(pos) {
        if method.params.iter().any(|(name, _)| name == symbol)
            || method.body_open_brace.is_some_and(|open| {
                collect_scoped_locals(masked, text, open, pos).iter().any(|(name, _, _)| name == symbol)
            })
        {
            return false;
        }
    }
    for ty in parsed.enclosing_types_at(pos) {
        if ty.fields.get(symbol).is_some_and(|f| f.offset == pos) {
            return false;
        }
        let fields = index.field_declarations(&ty.name, parsed.imports.package.as_deref(), symbol);
        if !fields.is_empty() {
            return matches(fields);
        }
    }
    matches(imported_fields(index, &parsed.imports, symbol))
}

fn scan_file_for_usages(
    rel_str: &str,
    file_name: &str,
    content: &str,
    bytes: &[u8],
    symbol: &str,
    sym_bytes: &[u8],
    norm_source_path: Option<&str>,
    source_line: Option<usize>,
    target: Option<&TargetDeclMeta>,
    constant: bool,
    family: Option<&CompatibleFamily>,
    index: &JvmTypeIndex,
) -> Vec<RankedMatch> {
    let masked = mask_java_like_source(bytes);
    let masked_str = std::str::from_utf8(&masked).unwrap_or("");
    let parsed = parse_jvm_file(rel_str.to_string(), &masked);

    // Visibility pre-filter at file level!
    if let Some(meta) = target {
        let is_same_file = norm_source_path == Some(rel_str);
        match meta.visibility {
            Visibility::Private if !is_same_file => return Vec::new(),
            Visibility::PackagePrivate => {
                if let Some(ref target_pkg) = meta.owner_package {
                    if parsed.imports.package.as_deref() != Some(target_pkg.as_str()) {
                        return Vec::new();
                    }
                }
            }
            Visibility::Protected => {
                if let Some(ref target_pkg) = meta.owner_package {
                    let same_pkg = parsed.imports.package.as_deref() == Some(target_pkg.as_str());
                    let has_subtype = family.is_some_and(|fam| {
                        parsed.types.iter().any(|t| {
                            fam.matches(&t.name, parsed.imports.package.as_deref(), &parsed.imports)
                        })
                    });
                    if !same_pkg && !has_subtype {
                        return Vec::new();
                    }
                }
            }
            _ => {}
        }
    }

    let line_starts = build_line_starts(bytes);
    let is_same_file = norm_source_path == Some(rel_str);
    let file_has_family_access = family.is_some_and(|fam| {
        is_same_file || fam.file_has_access(&masked, &parsed.imports)
    });
    let is_test = is_test_source_path(rel_str);
    let prefix_overlap = norm_source_path
        .map(|src| common_dir_prefix_len(rel_str, src))
        .unwrap_or(0);

    let mut local_matches = Vec::new();
    let mut search_from = 0usize;
    while search_from + sym_bytes.len() <= masked.len() {
        let Some(rel_pos) = masked[search_from..]
            .windows(sym_bytes.len())
            .position(|w| w == sym_bytes)
        else {
            break;
        };
        let idx = search_from + rel_pos;
        let end_idx = idx + sym_bytes.len();
        search_from = end_idx;

        let left_ok = idx == 0 || !is_ident_byte(masked[idx - 1]);
        let right_ok = end_idx == masked.len() || !is_ident_byte(masked[end_idx]);
        if !left_ok || !right_ok {
            continue;
        }

        let line_idx = match line_starts.binary_search(&idx) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        };
        let line_num = line_idx + 1;
        let line_start = line_starts[line_idx];
        let line_end_raw = line_starts
            .get(line_idx + 1)
            .map(|&s| s.saturating_sub(1))
            .unwrap_or(bytes.len());
        let line_end = if line_end_raw > line_start && bytes[line_end_raw - 1] == b'\r' {
            line_end_raw - 1
        } else {
            line_end_raw
        };

        // Skip `import` / `package` lines.
        let line_prefix = masked[line_start..line_end]
            .iter()
            .position(|b| !b.is_ascii_whitespace())
            .map(|off| word_starting_at(&masked, line_start + off))
            .unwrap_or(b"");
        if line_prefix == b"import" || line_prefix == b"package" {
            continue;
        }

        if is_java_method_declaration_at(&masked, idx, end_idx, sym_bytes) {
            continue;
        }
        if !constant && is_same_file && source_line == Some(line_num) {
            continue;
        }

        let next_pos = skip_ws_fwd(&masked, end_idx);
        let has_paren = masked.get(next_pos) == Some(&b'(');
        let prev_pos = prev_non_ws(&masked, idx);
        let is_method_ref =
            prev_pos.is_some_and(|p| p > 0 && masked[p] == b':' && masked[p - 1] == b':');
        if constant {
            if has_paren || is_method_ref || !target.is_some_and(|target| {
                constant_usage_matches(&parsed, &masked, masked_str, idx, symbol, target, index)
            }) {
                continue;
            }
        } else if !has_paren && !is_method_ref {
            continue;
        }

        // Arity check for call sites (`(...)`, skipped for `::` method refs).
        if has_paren {
            if let Some(meta) = target {
                if let (Some(min_a), Some(max_a)) = (meta.min_arity, meta.max_arity) {
                    if let Some(arg_count) = count_call_args(&masked, next_pos) {
                        if arg_count < min_a || arg_count > max_a {
                            continue;
                        }
                    }
                }
            }
        }

        // Determine call-site receiver & strictly filter against `CompatibleFamily`.
        let mut tier = 0u8;
        let mut confidence: Option<String> = Some("exact".to_string());

        if let Some(fam) = family {
            let is_dot = prev_pos.is_some_and(|p| masked[p] == b'.');
            let sep_pos = if is_dot {
                prev_pos
            } else if is_method_ref {
                prev_pos.map(|p| p - 1)
            } else {
                None
            };

            if let Some(sep) = sep_pos {
                let Some(recv_expr) = extract_receiver_before(&masked, masked_str, sep) else {
                    if !file_has_family_access {
                        continue;
                    }
                    tier = 1;
                    confidence = Some("possible".to_string());
                    // keep fallback
                    let enclosing_name = parsed.enclosing_type_at(idx).map(|t| t.name.clone());
                    let raw_line = &content[line_start..line_end];
                    let (line_text, match_start, match_end) =
                        build_line_preview(raw_line, idx - line_start, sym_bytes.len());
                    local_matches.push(RankedMatch {
                        tier,
                        distance: 0,
                        is_test,
                        prefix_overlap,
                        item: WorkspaceSymbolMatch {
                            path: rel_str.to_string(),
                            name: file_name.to_string(),
                            line: line_num,
                            line_text,
                            match_start,
                            match_end,
                            is_declaration: false,
                            owner_type: enclosing_name,
                            confidence,
                        },
                    });
                    continue;
                };

                if recv_expr == "this" {
                    let ok = parsed.enclosing_types_at(idx).iter().any(|ty| {
                        fam.matches(&ty.name, parsed.imports.package.as_deref(), &parsed.imports)
                    });
                    if !ok {
                        continue;
                    }
                } else if recv_expr == "super" {
                    let ok = parsed.enclosing_types_at(idx).iter().any(|ty| {
                        index
                            .collect_supertypes(&ty.name, parsed.imports.package.as_deref())
                            .iter()
                            .any(|sup| fam.matches(&sup.name, sup.package.as_deref(), &parsed.imports))
                    });
                    if !ok {
                        continue;
                    }
                } else if let Some(resolved) = resolve_expression_type(
                    &recv_expr,
                    &parsed,
                    &masked,
                    masked_str,
                    idx,
                    index,
                    0,
                ) {
                    if !fam.matches(
                        &resolved.type_ref.name,
                        resolved.package.as_deref(),
                        &parsed.imports,
                    ) {
                        continue;
                    }
                } else {
                    // Receiver expression could not be resolved statically.
                    // Only keep as low-confidence fallback if the file actually has visibility/access to a family type!
                    if !file_has_family_access {
                        continue;
                    }
                    tier = 1;
                    confidence = Some("possible".to_string());
                }
            } else {
                // Unqualified bare call `preCheck(...)`:
                // Valid ONLY if inside an enclosing type in `CompatibleFamily` OR matching `import static`!
                let in_family_type = parsed.enclosing_types_at(idx).iter().any(|ty| {
                    fam.matches(&ty.name, parsed.imports.package.as_deref(), &parsed.imports)
                });
                let via_static_import = fam.matches_static_import(symbol, &parsed.imports);
                if !in_family_type && !via_static_import {
                    continue;
                }
            }
        }

        let enclosing_name = parsed.enclosing_type_at(idx).map(|t| t.name.clone());
        let raw_line = &content[line_start..line_end];
        let (line_text, match_start, match_end) =
            build_line_preview(raw_line, idx - line_start, sym_bytes.len());

        local_matches.push(RankedMatch {
            tier,
            distance: 0,
            is_test,
            prefix_overlap,
            item: WorkspaceSymbolMatch {
                path: rel_str.to_string(),
                name: file_name.to_string(),
                line: line_num,
                line_text,
                match_start,
                match_end,
                is_declaration: false,
                owner_type: enclosing_name,
                confidence,
            },
        });
    }

    local_matches
}

fn build_decl_match_from_file(
    canon_cwd: &Path,
    rel_path: &str,
    symbol: &str,
    (line, offset): (usize, usize),
    owner_type: &str,
    tier: u8,
    distance: usize,
    norm_source_path: Option<&str>,
) -> Option<RankedMatch> {
    let bytes = read_source_file_on_disk(canon_cwd, rel_path)?;
    let content = std::str::from_utf8(&bytes).ok()?;
    let line_starts = build_line_starts(&bytes);
    let line_idx = line.checked_sub(1)?;
    let line_start = *line_starts.get(line_idx)?;
    let line_end_raw = line_starts
        .get(line_idx + 1)
        .map(|&s| s.saturating_sub(1))
        .unwrap_or(bytes.len());
    let line_end = if line_end_raw > line_start && bytes[line_end_raw - 1] == b'\r' {
        line_end_raw - 1
    } else {
        line_end_raw
    };
    let raw_line = &content[line_start..line_end];
    let rel_off = offset
        .checked_sub(line_start)
        .filter(|&o| raw_line.get(o..o + symbol.len()) == Some(symbol))?;
    let (line_text, match_start, match_end) = build_line_preview(raw_line, rel_off, symbol.len());
    let file_name = Path::new(rel_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel_path.to_string());
    let prefix_overlap = norm_source_path
        .map(|src| common_dir_prefix_len(rel_path, src))
        .unwrap_or(0);

    Some(RankedMatch {
        tier,
        distance,
        is_test: is_test_source_path(rel_path),
        prefix_overlap,
        item: WorkspaceSymbolMatch {
            path: rel_path.to_string(),
            name: file_name,
            line,
            line_text,
            match_start,
            match_end,
            is_declaration: true,
            owner_type: Some(owner_type.to_string()),
            confidence: Some(if tier == 0 { "exact" } else { "possible" }.to_string()),
        },
    })
}

fn search_declarations(
    canon_cwd: &Path,
    opts: &SearchSymbolOptions<'_>,
    allowed_exts: &[String],
    norm_source_path: Option<&str>,
    index: &JvmTypeIndex,
) -> Vec<WorkspaceSymbolMatch> {
    let symbol = opts.symbol;
    let arity = opts.arity;
    let call_kind = opts.call_kind;

    if opts.call_kind == Some("constant") {
        let imports = norm_source_path
            .and_then(|path| read_source_file_on_disk(canon_cwd, path))
            .map(|bytes| parse_imports(&String::from_utf8_lossy(&mask_java_like_source(&bytes))))
            .unwrap_or_default();
        let mut fields = opts.owner_type.map(|owner| {
            index.field_declarations(owner, opts.owner_package, symbol)
        }).unwrap_or_default();
        if fields.is_empty() && opts.receiver_expr.is_none() {
            fields = imported_fields(index, &imports, symbol);
        }
        let mut seen = HashSet::new();
        return fields.into_iter()
            .filter(|(ty, f)| seen.insert((&ty.rel_path, f.offset)))
            .filter_map(|(ty, f)| {
                build_decl_match_from_file(canon_cwd, &ty.rel_path, symbol,
                    (f.line, f.offset), &ty.id.name, 0, 0, norm_source_path).map(|m| m.item)
            }).collect();
    }

    // 1. Try resolving target type from `receiver_expr` (e.g., chained call `selector.select(ds)` or `this.field`)
    let mut target_type: Option<(String, Option<String>)> = opts
        .owner_type
        .map(str::trim)
        .filter(|s| !s.is_empty() && is_java_identifier(s))
        .map(|s| {
            let pkg = opts
                .owner_package
                .map(|p| p.trim().replace('.', "/").trim_matches('/').to_string())
                .filter(|p| !p.is_empty());
            (s.to_string(), pkg)
        });

    if let (Some(src_rel), Some(recv_expr)) = (norm_source_path, opts.receiver_expr) {
        let recv_trimmed = recv_expr.trim();
        if !recv_trimmed.is_empty() {
            if let Some(bytes) = read_source_file_on_disk(canon_cwd, src_rel) {
                let masked = mask_java_like_source(&bytes);
                let masked_str = std::str::from_utf8(&masked).unwrap_or("");
                let parsed = parse_jvm_file(src_rel.to_string(), &masked);
                let line_starts = build_line_starts(&bytes);
                let pos = opts
                    .source_line
                    .and_then(|l| line_starts.get(l.saturating_sub(1)).copied())
                    .unwrap_or(0);
                if let Some(resolved) = resolve_expression_type(
                    recv_trimmed,
                    &parsed,
                    &masked,
                    masked_str,
                    pos,
                    index,
                    0,
                ) {
                    target_type = Some((resolved.type_ref.name, resolved.package));
                }
            }
        }
    }

    // 2. If target type is known, walk its hierarchy (`T` + transitive supertypes, respecting `super`/`inherited`).
    if let Some((ref ty_name, ref ty_pkg)) = target_type {
        let skip_self = matches!(call_kind, Some("super" | "inherited"));
        let mut queue: VecDeque<(TypeId, usize)> = VecDeque::new();
        let mut visited: HashSet<TypeId> = HashSet::new();

        let seed_types = index.find_types(ty_name, ty_pkg.as_deref());
        if skip_self {
            for ty in &seed_types {
                visited.insert(ty.id.clone());
                for sup in &ty.supertypes {
                    queue.push_back((sup.clone(), 1));
                }
            }
        } else if !seed_types.is_empty() {
            for ty in &seed_types {
                queue.push_back((ty.id.clone(), 0));
            }
        } else {
            queue.push_back((
                TypeId {
                    package: ty_pkg.clone(),
                    name: ty_name.clone(),
                },
                0,
            ));
        }

        let mut hierarchy_matches: Vec<RankedMatch> = Vec::new();
        let mut seen_locs: HashSet<(String, usize)> = HashSet::new();

        while let Some((cur_id, dist)) = queue.pop_front() {
            if !visited.insert(cur_id.clone()) {
                continue;
            }
            for ty in index.find_types(&cur_id.name, cur_id.package.as_deref()) {
                for m in &ty.methods {
                    if m.name != symbol {
                        continue;
                    }
                    if arity.is_some_and(|a| a < m.min_arity || a > m.max_arity) {
                        continue;
                    }
                    if seen_locs.insert((ty.rel_path.clone(), m.line)) {
                        if let Some(rm) = build_decl_match_from_file(
                            canon_cwd,
                            &ty.rel_path,
                            symbol,
                            (m.line, m.offset),
                            &ty.id.name,
                            0,
                            dist,
                            norm_source_path,
                        ) {
                            hierarchy_matches.push(rm);
                        }
                    }
                }
                for sup in &ty.supertypes {
                    if !visited.contains(sup) {
                        queue.push_back((sup.clone(), dist + 1));
                    }
                }
            }
        }

        if !hierarchy_matches.is_empty() {
            hierarchy_matches.sort_by(|a, b| {
                a.tier
                    .cmp(&b.tier)
                    .then_with(|| a.distance.cmp(&b.distance))
                    .then_with(|| a.is_test.cmp(&b.is_test))
                    .then_with(|| b.prefix_overlap.cmp(&a.prefix_overlap))
                    .then_with(|| a.item.path.cmp(&b.item.path))
                    .then_with(|| a.item.line.cmp(&b.item.line))
            });
            hierarchy_matches.truncate(MAX_SYMBOL_MATCHES);
            return hierarchy_matches.into_iter().map(|r| r.item).collect();
        }

        // If target type & supertypes had no local declaration (e.g. external interface), check subtypes in workspace!
        if !skip_self {
            let mut sub_matches = Vec::new();
            for sub_id in index.collect_subtypes(ty_name, ty_pkg.as_deref()) {
                for ty in index.find_types(&sub_id.name, sub_id.package.as_deref()) {
                    for m in &ty.methods {
                        if m.name != symbol {
                            continue;
                        }
                        if arity.is_some_and(|a| a < m.min_arity || a > m.max_arity) {
                            continue;
                        }
                        if seen_locs.insert((ty.rel_path.clone(), m.line)) {
                            if let Some(rm) = build_decl_match_from_file(
                                canon_cwd,
                                &ty.rel_path,
                                symbol,
                                (m.line, m.offset),
                                &ty.id.name,
                                0,
                                1,
                                norm_source_path,
                            ) {
                                sub_matches.push(rm);
                            }
                        }
                    }
                }
            }
            if !sub_matches.is_empty() {
                sub_matches.sort_by(|a, b| {
                    a.is_test
                        .cmp(&b.is_test)
                        .then_with(|| b.prefix_overlap.cmp(&a.prefix_overlap))
                        .then_with(|| a.item.path.cmp(&b.item.path))
                        .then_with(|| a.item.line.cmp(&b.item.line))
                });
                sub_matches.truncate(MAX_SYMBOL_MATCHES);
                return sub_matches.into_iter().map(|r| r.item).collect();
            }
        }
        // A known receiver must never jump to an unrelated same-name method.
        return Vec::new();
    }

    // 3. Fallback when receiver type couldn't be resolved: search workspace declarations, filtered by arity if known.
    let mut fallback: Vec<RankedMatch> = Vec::new();
    let mut seen_locs: HashSet<(String, usize)> = HashSet::new();
    let allow_jvm = allowed_exts.iter().any(|e| e == "java" || e == "kt" || e == "kts");

    if allow_jvm {
        for ty in &index.types {
            for m in &ty.methods {
                if m.name != symbol {
                    continue;
                }
                let arity_ok = arity.is_none_or(|a| a >= m.min_arity && a <= m.max_arity);
                let tier = if arity_ok { 0 } else { 1 };
                if seen_locs.insert((ty.rel_path.clone(), m.line)) {
                    if let Some(rm) = build_decl_match_from_file(
                        canon_cwd,
                        &ty.rel_path,
                        symbol,
                        (m.line, m.offset),
                        &ty.id.name,
                        tier,
                        0,
                        norm_source_path,
                    ) {
                        fallback.push(rm);
                    }
                }
            }
        }
        if fallback.iter().any(|m| m.tier == 0) {
            fallback.retain(|m| m.tier == 0);
        }
    }

    fallback.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then_with(|| a.is_test.cmp(&b.is_test))
            .then_with(|| b.prefix_overlap.cmp(&a.prefix_overlap))
            .then_with(|| a.item.path.cmp(&b.item.path))
            .then_with(|| a.item.line.cmp(&b.item.line))
    });
    fallback.truncate(MAX_SYMBOL_MATCHES);
    fallback.into_iter().map(|r| r.item).collect()
}

pub fn search_workspace_symbol_with_options(
    cwd: &Path,
    opts: &SearchSymbolOptions<'_>,
) -> Result<Vec<WorkspaceSymbolMatch>, ProjectFileError> {
    let canon_cwd = canonicalize_cwd(cwd)?;
    let symbol = opts.symbol.trim();
    if symbol.is_empty() || symbol.len() > 128 || !is_java_identifier(symbol) {
        return Err(ProjectFileError::bad_request(format!(
            "非法符号名称: {symbol}"
        )));
    }
    let search_decls = match opts.mode {
        "usages" => false,
        "declarations" => true,
        other => {
            return Err(ProjectFileError::bad_request(format!(
                "不支持的符号搜索模式: {other}"
            )))
        }
    };

    let allowed_exts: Vec<String> = if opts.exts.is_empty() {
        vec!["java".to_string(), "kt".to_string()]
    } else {
        opts.exts
            .iter()
            .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
            .filter(|e| !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .collect()
    };

    let norm_source_path = opts
        .source_path
        .map(|p| {
            p.trim()
                .replace('\\', "/")
                .trim_start_matches("./")
                .trim_start_matches('/')
                .to_string()
        })
        .filter(|p| !p.is_empty());

    let index = get_or_build_jvm_index(&canon_cwd);

    if search_decls {
        let mut normalized_opts = opts.clone();
        normalized_opts.symbol = symbol;
        return Ok(search_declarations(
            &canon_cwd,
            &normalized_opts,
            &allowed_exts,
            norm_source_path.as_deref(),
            &index,
        ));
    }

    // Usages mode
    let mut normalized_opts = opts.clone();
    normalized_opts.symbol = symbol;
    let target_meta =
        resolve_target_decl_meta(&canon_cwd, &normalized_opts, norm_source_path.as_deref());
    let constant = opts.call_kind == Some("constant");
    let family = target_meta.as_ref().filter(|_| !constant).map(|meta| {
        index.compatible_family(
            &meta.owner_type,
            meta.owner_package.as_deref(),
            symbol,
            meta.min_arity,
            meta.max_arity,
        )
    });

    // Fast path: `private` method only exists within the declaring compilation unit!
    if let (Some(meta), Some(src_rel)) = (target_meta.as_ref(), norm_source_path.as_deref()) {
        if meta.visibility == Visibility::Private {
            if let Some(bytes) = read_source_file_on_disk(&canon_cwd, src_rel) {
                if let Ok(content) = std::str::from_utf8(&bytes) {
                    let file_name = Path::new(src_rel)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| src_rel.to_string());
                    let mut matches = scan_file_for_usages(
                        src_rel,
                        &file_name,
                        content,
                        &bytes,
                        symbol,
                        symbol.as_bytes(),
                        Some(src_rel),
                        opts.source_line,
                        Some(meta),
                        constant,
                        family.as_ref(),
                        &index,
                    );
                    matches.sort_by(|a, b| {
                        a.item
                            .line
                            .cmp(&b.item.line)
                            .then_with(|| a.item.match_start.cmp(&b.item.match_start))
                    });
                    matches.truncate(MAX_SYMBOL_MATCHES);
                    return Ok(matches.into_iter().map(|r| r.item).collect());
                }
            }
        }
    }

    let collected: Mutex<Vec<RankedMatch>> = Mutex::new(Vec::new());
    let sym_bytes = symbol.as_bytes();

    // Parallel workspace scan — NEVER quit early on rejected raw hits!
    let walker = ignore::WalkBuilder::new(&canon_cwd)
        .standard_filters(true)
        .hidden(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target" | ".idea" | "dist" | "build" | ".gradle")
                )
        })
        .build_parallel();

    walker.run(|| {
        let canon_cwd = &canon_cwd;
        let allowed_exts = &allowed_exts;
        let norm_source_path = norm_source_path.as_deref();
        let target_meta = target_meta.as_ref();
        let family = family.as_ref();
        let index = &index;
        let collected = &collected;

        Box::new(move |entry| {
            let Ok(dir_entry) = entry else {
                return ignore::WalkState::Continue;
            };
            if dir_entry.depth() == 0 {
                return ignore::WalkState::Continue;
            }
            let Some(ft) = dir_entry.file_type() else {
                return ignore::WalkState::Continue;
            };
            if !ft.is_file() || ft.is_symlink() {
                return ignore::WalkState::Continue;
            }
            let path = dir_entry.path();
            let Some(ext) = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
            else {
                return ignore::WalkState::Continue;
            };
            if !allowed_exts.iter().any(|allowed| allowed == &ext) {
                return ignore::WalkState::Continue;
            }
            let Ok(meta) = fs::metadata(path) else {
                return ignore::WalkState::Continue;
            };
            if meta.len() == 0 || meta.len() > MAX_TEXT_BYTES as u64 {
                return ignore::WalkState::Continue;
            }
            let Ok(bytes) = fs::read(path) else {
                return ignore::WalkState::Continue;
            };
            let check_len = bytes.len().min(BINARY_CHECK_BYTES);
            if bytes[..check_len].contains(&0) {
                return ignore::WalkState::Continue;
            }
            let Ok(content) = std::str::from_utf8(&bytes) else {
                return ignore::WalkState::Continue;
            };
            if !content.contains(symbol) {
                return ignore::WalkState::Continue;
            }
            let Ok(rel) = path.strip_prefix(canon_cwd) else {
                return ignore::WalkState::Continue;
            };
            let rel_str = to_posix_rel(rel);
            let file_name = dir_entry.file_name().to_string_lossy().into_owned();

            let local_matches = scan_file_for_usages(
                &rel_str,
                &file_name,
                content,
                &bytes,
                symbol,
                sym_bytes,
                norm_source_path,
                opts.source_line,
                target_meta,
                constant,
                family,
                index,
            );
            if !local_matches.is_empty() {
                if let Ok(mut guard) = collected.lock() {
                    guard.extend(local_matches);
                }
            }
            ignore::WalkState::Continue
        })
    });

    let mut ranked = collected
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ranked.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then_with(|| a.is_test.cmp(&b.is_test))
            .then_with(|| b.prefix_overlap.cmp(&a.prefix_overlap))
            .then_with(|| a.item.path.cmp(&b.item.path))
            .then_with(|| a.item.line.cmp(&b.item.line))
            .then_with(|| a.item.match_start.cmp(&b.item.match_start))
    });
    ranked.truncate(MAX_SYMBOL_MATCHES);
    Ok(ranked.into_iter().map(|r| r.item).collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn jvm_index_invalidation_ignores_non_jvm_files() {
        assert!(affects_jvm_index("src/main/java/com/example/App.java"));
        assert!(affects_jvm_index("src/Main.kt"));
        assert!(affects_jvm_index("build.gradle.kts"));
        assert!(affects_jvm_index("pom.xml"));
        assert!(!affects_jvm_index("README.md"));
        assert!(!affects_jvm_index("docs/notes.txt"));
        assert!(!affects_jvm_index("src/lib.rs"));
        assert!(!affects_jvm_index("src/App.tsx"));
    }

    use super::*;

    fn temp_workspace(label: &str) -> PathBuf {
        let unique = format!(
            "helm-code-nav-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_files(root: &Path, files: &[(&str, &str)]) {
        for (rel, body) in files {
            let path = root.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }
    }

    #[test]
    fn constant_navigation_respects_imports_inheritance_packages_and_shadowing() {
        let dir = temp_workspace("constant-navigation");
        write_files(&dir, &[
            ("Errors.java", r#"package example;
public interface Errors {
    String INVALID_INPUT = "invalid";
    String ALIAS = INVALID_INPUT;
}"#),
            ("Other.java", r#"package other;
public class Errors { public static final String INVALID_INPUT = "other"; }"#),
            ("Use.java", r#"package example;
class Use {
    String a = Errors.INVALID_INPUT;
    String b = other.Errors.INVALID_INPUT;
    String c = "Errors.INVALID_INPUT";
    // Errors.INVALID_INPUT
    String d = example.Errors.INVALID_INPUT;
}"#),
            ("Child.java", r#"package example;
class Child implements Errors {
    String read() { return INVALID_INPUT; }
    String local(String INVALID_INPUT) { return INVALID_INPUT; }
}"#),
            ("Explicit.java", r#"package client;
import static example.Errors.INVALID_INPUT;
class Explicit { String a = INVALID_INPUT; }"#),
            ("Star.java", r#"package client;
import static example.Errors.*;
class Star { String a = INVALID_INPUT; }"#),
            ("Hidden.java", r#"package example;
class Hidden implements Errors {
    static final String INVALID_INPUT = "local";
    String a = INVALID_INPUT;
}"#),
        ]);
        let opts = SearchSymbolOptions {
            symbol: "INVALID_INPUT", mode: "usages", source_path: Some("Errors.java"),
            source_line: Some(3), owner_type: Some("Errors"), owner_package: Some("example"),
            call_kind: Some("constant"), ..Default::default()
        };
        let hits = search_workspace_symbol_with_options(&dir, &opts).unwrap();
        let defs: Vec<_> = [("Star.java", "Star", "client"), ("Child.java", "Child", "example")]
            .into_iter().map(|(path, owner, pkg)| {
                search_workspace_symbol_with_options(&dir, &SearchSymbolOptions {
                    mode: "declarations", source_path: Some(path), owner_type: Some(owner),
                    owner_package: Some(pkg), ..opts.clone()
                }).unwrap()
            }).collect();
        fs::remove_dir_all(&dir).unwrap();
        let locations: Vec<_> = hits.iter().map(|m| (m.path.as_str(), m.line)).collect();
        assert_eq!(locations, [("Child.java", 3), ("Errors.java", 4), ("Explicit.java", 3),
            ("Star.java", 3), ("Use.java", 3), ("Use.java", 7)]);
        for matches in defs {
            assert_eq!(matches.len(), 1);
            assert_eq!(matches[0].path, "Errors.java");
            assert_eq!(matches[0].line, 3);
        }
    }

    #[test]
    fn known_owner_never_falls_back_to_unrelated_or_incompatible_declarations() {
        let dir = temp_workspace("known-owner");
        write_files(&dir, &[
            ("Archive.java", "class Archive extends Base { void check(int n) {} }"),
            ("Base.java", "class Base { void check() {} }"),
            ("Import.java", "class Import { void preCheck() {} }"),
        ]);
        let search = |symbol, arity, call_kind| {
            search_workspace_symbol_with_options(&dir, &SearchSymbolOptions {
                symbol,
                mode: "declarations",
                owner_type: Some("Archive"),
                arity: Some(arity),
                call_kind,
                ..Default::default()
            }).unwrap()
        };
        let inherited = search("check", 0, None);
        let missing = search("preCheck", 0, Some("inherited"));
        let mismatch = search("check", 2, None);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(inherited.len(), 1);
        assert_eq!(inherited[0].name, "Base.java");
        assert!(missing.is_empty(), "{missing:?}");
        assert!(mismatch.is_empty(), "{mismatch:?}");
    }

    #[test]
    fn excludes_unrelated_classes_same_file_other_receiver_and_bare_calls() {
        let dir = temp_workspace("receiver-precision");
        write_files(
            &dir,
            &[
                (
                    "src/main/java/com/example/archive/ArchivePreCheckService.java",
                    r#"package com.example.archive;
public class ArchivePreCheckService {
    public boolean preCheck(String task) {
        return task != null;
    }
}
"#,
                ),
                (
                    "src/main/java/com/example/engine/OnlineEngine.java",
                    r#"package com.example.engine;
public class OnlineEngine {
    public boolean preCheck(String task) {
        return preCheck(task);
    }
}
"#,
                ),
                (
                    "src/main/java/com/example/importjob/ImportTaskExecutor.java",
                    r#"package com.example.importjob;
public class ImportTaskExecutor {
    public boolean preCheck(String task) {
        return true;
    }
}
"#,
                ),
                (
                    "src/main/java/com/example/archive/ArchiveNode.java",
                    r#"package com.example.archive;
import com.example.engine.OnlineEngine;
public class ArchiveNode {
    private ArchivePreCheckService archiveService;
    private OnlineEngine onlineEngine;
    void run(String task) {
        archiveService.preCheck(task);
        onlineEngine.preCheck(task);
    }
}
"#,
                ),
                (
                    "src/main/java/com/example/importjob/ImportNode.java",
                    r#"package com.example.importjob;
public class ImportNode {
    private ImportTaskExecutor executor;
    void run(String task) {
        executor.preCheck(task);
    }
}
"#,
                ),
                (
                    "src/main/java/com/example/review/ReviewModule.java",
                    r#"package com.example.review;
public class ReviewModule {
    void check(String wf) {
        preCheck(wf);
    }
    void preCheck(String wf) {}
}
"#,
                ),
            ],
        );

        let usages = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "preCheck",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/main/java/com/example/archive/ArchivePreCheckService.java"),
                source_line: Some(3),
                owner_type: Some("ArchivePreCheckService"),
                owner_package: Some("com/example/archive"),
                ..Default::default()
            },
        )
        .unwrap();

        let summary: Vec<(&str, usize)> = usages.iter().map(|m| (m.name.as_str(), m.line)).collect();
        // MUST match ONLY ArchiveNode line 7 (`archiveService.preCheck(task)`),
        // rejecting ArchiveNode line 8 (`onlineEngine.preCheck`), ImportNode, ReviewModule, OnlineEngine!
        assert_eq!(summary, vec![("ArchiveNode.java", 7)]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn enforces_package_isolation_visibility_arity_and_varargs() {
        let dir = temp_workspace("pkg-vis-arity");
        write_files(
            &dir,
            &[
                (
                    "src/com/alpha/CheckService.java",
                    r#"package com.alpha;
public class CheckService {
    public void validate(String a) {
        helper();
    }
    public void validate(String a, int b) {}
    public void logAll(String... tags) {}
    private void helper() {}
    void packageOnly() {}
}
"#,
                ),
                (
                    "src/com/beta/CheckService.java",
                    r#"package com.beta;
public class CheckService {
    public void validate(String a) {}
    private void helper() {}
}
"#,
                ),
                (
                    "src/com/alpha/AlphaCaller.java",
                    r#"package com.alpha;
public class AlphaCaller {
    private CheckService svc;
    void run() {
        svc.validate("x");
        svc.validate("x", 2);
        svc.logAll();
        svc.logAll("a", "b", "c");
        svc.packageOnly();
    }
}
"#,
                ),
                (
                    "src/com/beta/BetaCaller.java",
                    r#"package com.beta;
public class BetaCaller {
    private CheckService svc;
    void run() {
        svc.validate("x");
        helper();
    }
    private void helper() {}
}
"#,
                ),
            ],
        );

        // 1-arg validate in com.alpha matches ONLY AlphaCaller:5 (not 2-arg line 6, not com.beta BetaCaller)
        let one_arg = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "validate",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/com/alpha/CheckService.java"),
                source_line: Some(3),
                owner_type: Some("CheckService"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            one_arg.iter().map(|m| (m.name.as_str(), m.line)).collect::<Vec<_>>(),
            vec![("AlphaCaller.java", 5)]
        );

        // Varargs logAll matches both 0-arg and 3-arg calls
        let varargs = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "logAll",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/com/alpha/CheckService.java"),
                source_line: Some(7),
                owner_type: Some("CheckService"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            varargs.iter().map(|m| (m.name.as_str(), m.line)).collect::<Vec<_>>(),
            vec![("AlphaCaller.java", 7), ("AlphaCaller.java", 8)]
        );

        // Private helper only matches inside CheckService.java (never BetaCaller.java)
        let priv_hits = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "helper",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/com/alpha/CheckService.java"),
                source_line: Some(8),
                owner_type: Some("CheckService"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            priv_hits.iter().map(|m| (m.name.as_str(), m.line)).collect::<Vec<_>>(),
            vec![("CheckService.java", 4)]
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn supports_interface_polymorphism_inheritance_static_imports_and_chained_calls() {
        let dir = temp_workspace("poly-chain");
        write_files(
            &dir,
            &[
                (
                    "src/com/demo/PreChecker.java",
                    r#"package com.demo;
public interface PreChecker {
    boolean runCheck(String req);
}
"#,
                ),
                (
                    "src/com/demo/ArchiveChecker.java",
                    r#"package com.demo;
public class ArchiveChecker implements PreChecker {
    @Override
    public boolean runCheck(String req) {
        return true;
    }
    public static boolean staticCheck(String req) {
        return true;
    }
}
"#,
                ),
                (
                    "src/com/demo/ExtendedArchiveChecker.java",
                    r#"package com.demo;
public class ExtendedArchiveChecker extends ArchiveChecker {
    void work(String req) {
        runCheck(req);
        super.runCheck(req);
    }
}
"#,
                ),
                (
                    "src/com/demo/CheckerSelector.java",
                    r#"package com.demo;
import java.util.Map;
import static com.demo.ArchiveChecker.staticCheck;
public class CheckerSelector {
    private Map<String, ArchiveChecker> registry;
    public ArchiveChecker select(String key) {
        return registry.get(key);
    }
    void invokeAll(PreChecker iface, CheckerSelector selector, String req) {
        iface.runCheck(req);
        selector.select(req).runCheck(req);
        registry.get(req).runCheck(req);
        new ArchiveChecker().runCheck(req);
        staticCheck(req);
    }
}
"#,
                ),
            ],
        );

        let usages = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "runCheck",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/com/demo/ArchiveChecker.java"),
                source_line: Some(4),
                owner_type: Some("ArchiveChecker"),
                ..Default::default()
            },
        )
        .unwrap();
        let hits: Vec<(&str, usize)> = usages.iter().map(|m| (m.name.as_str(), m.line)).collect();
        assert!(hits.contains(&("CheckerSelector.java", 10)), "interface call missing: {hits:?}");
        assert!(hits.contains(&("CheckerSelector.java", 11)), "chained call missing: {hits:?}");
        assert!(hits.contains(&("CheckerSelector.java", 12)), "Map.get call missing: {hits:?}");
        assert!(hits.contains(&("CheckerSelector.java", 13)), "new ctor call missing: {hits:?}");
        assert!(hits.contains(&("ExtendedArchiveChecker.java", 4)), "subclass bare call missing: {hits:?}");
        assert!(hits.contains(&("ExtendedArchiveChecker.java", 5)), "super call missing: {hits:?}");

        // Static import usage
        let static_usages = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "staticCheck",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/com/demo/ArchiveChecker.java"),
                source_line: Some(7),
                owner_type: Some("ArchiveChecker"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            static_usages.iter().map(|m| (m.name.as_str(), m.line)).collect::<Vec<_>>(),
            vec![("CheckerSelector.java", 14)]
        );

        // Declarations mode: chained `selector.select(req).runCheck(req)` resolves directly to ArchiveChecker.runCheck!
        let chained_decls = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "runCheck",
                mode: "declarations",
                exts: &["java".to_string()],
                source_path: Some("src/com/demo/CheckerSelector.java"),
                source_line: Some(11),
                arity: Some(1),
                receiver_expr: Some("selector.select(req)"),
                call_kind: Some("chained"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(chained_decls[0].name, "ArchiveChecker.java");
        assert_eq!(chained_decls[0].line, 4);

        // Declarations mode: `super.runCheck(req)` inside ExtendedArchiveChecker jumps to ArchiveChecker!
        let super_decls = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "runCheck",
                mode: "declarations",
                exts: &["java".to_string()],
                source_path: Some("src/com/demo/ExtendedArchiveChecker.java"),
                source_line: Some(5),
                owner_type: Some("ExtendedArchiveChecker"),
                arity: Some(1),
                call_kind: Some("super"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(super_decls[0].name, "ArchiveChecker.java");
        assert_eq!(super_decls[0].line, 4);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn lexical_scope_prevents_cross_method_variable_shadowing_leak() {
        let dir = temp_workspace("lexical-scope");
        write_files(
            &dir,
            &[
                (
                    "src/com/demo/ArchiveSvc.java",
                    "package com.demo;\npublic class ArchiveSvc { public void go() {} }\n",
                ),
                (
                    "src/com/demo/ImportSvc.java",
                    "package com.demo;\npublic class ImportSvc { public void go() {} }\n",
                ),
                (
                    "src/com/demo/Coordinator.java",
                    r#"package com.demo;
public class Coordinator {
    void methodA() {
        ImportSvc svc = new ImportSvc();
        svc.go();
    }
    void methodB() {
        svc.go();
    }
    private ArchiveSvc svc;
}
"#,
                ),
            ],
        );

        let archive_hits = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "go",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/com/demo/ArchiveSvc.java"),
                source_line: Some(2),
                owner_type: Some("ArchiveSvc"),
                ..Default::default()
            },
        )
        .unwrap();
        // methodB uses field `ArchiveSvc svc`, NOT methodA's local `ImportSvc svc`!
        assert_eq!(
            archive_hits.iter().map(|m| (m.name.as_str(), m.line)).collect::<Vec<_>>(),
            vec![("Coordinator.java", 8)]
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn never_truncates_real_usages_behind_450_unrelated_files() {
        let dir = temp_workspace("no-truncation");
        write_files(
            &dir,
            &[(
                "src/com/demo/TargetService.java",
                "package com.demo;\npublic class TargetService { public void execute() {} }\n",
            )],
        );
        // Create 450 unrelated files each calling execute() on an unrelated local class.
        for i in 0..450 {
            let rel = format!("src/com/noise/Noise{i:03}.java");
            let body = format!(
                "package com.noise;\npublic class Noise{i:03} {{ void execute() {{}} void run() {{ execute(); }} }}\n"
            );
            let path = dir.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }
        write_files(
            &dir,
            &[(
                "src/com/zzz/RealCaller.java",
                "package com.zzz;\nimport com.demo.TargetService;\npublic class RealCaller {\n    private TargetService target;\n    void run() { target.execute(); }\n}\n",
            )],
        );

        let usages = search_workspace_symbol_with_options(
            &dir,
            &SearchSymbolOptions {
                symbol: "execute",
                mode: "usages",
                exts: &["java".to_string()],
                source_path: Some("src/com/demo/TargetService.java"),
                source_line: Some(2),
                owner_type: Some("TargetService"),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            usages.iter().map(|m| (m.name.as_str(), m.line)).collect::<Vec<_>>(),
            vec![("RealCaller.java", 5)]
        );
        fs::remove_dir_all(&dir).unwrap();
    }
}
