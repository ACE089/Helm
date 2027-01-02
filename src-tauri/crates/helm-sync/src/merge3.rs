//! Pure-Rust 3-way line-based text merge (zero external crates, zero `git merge-file`).
//!
//! Works identically in M3 (Git) and M4 (stripped `PATH` with no `git` binary).
//! Emits clean merged output when changes do not overlap (or make identical edits),
//! and structured `ConflictHunk`s + diff3-style conflict markers (`<<<<<<< Local` /
//! `||||||| Base` / `=======` / `>>>>>>> Remote`) compatible with Helm's 3-pane
//! `MergeEditor`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictHunk {
    pub base_start: usize,
    pub base_len: usize,
    pub local_start: usize,
    pub local_len: usize,
    pub remote_start: usize,
    pub remote_len: usize,
    pub base: String,
    pub local: String,
    pub remote: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Merge3Result {
    pub merged_text: String,
    pub clean: bool,
    pub hunks: Vec<ConflictHunk>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_markers: Option<String>,
}

/// Split text into line slices preserving each line's trailing newline (`\n`) so
/// round-trip concatenation is lossless (including missing trailing newline at EOF).
fn split_lines_lossless(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split_inclusive('\n').collect()
}

/// Edit hunk against `base`: replaces `base[base_start..base_end]` with `side[side_start..side_end]`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DiffSpan {
    base_start: usize,
    base_end: usize,
    side_start: usize,
    side_end: usize,
}

/// Myers O((N+M)D) shortest edit script producing matched anchor pairs `(base_idx, side_idx)`.
fn myers_matches<'a>(base: &[&'a str], side: &[&'a str]) -> Vec<(usize, usize)> {
    let n = base.len();
    let m = side.len();
    if n == 0 || m == 0 {
        return Vec::new();
    }

    // Strip common prefix and suffix to keep `D` small on large files.
    let mut prefix = 0usize;
    while prefix < n && prefix < m && base[prefix] == side[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < (n - prefix)
        && suffix < (m - prefix)
        && base[n - 1 - suffix] == side[m - 1 - suffix]
    {
        suffix += 1;
    }

    let mut anchors = Vec::with_capacity(n.min(m));
    for i in 0..prefix {
        anchors.push((i, i));
    }

    let a = &base[prefix..n - suffix];
    let b = &side[prefix..m - suffix];
    let an = a.len();
    let bm = b.len();

    if an > 0 && bm > 0 {
        let max_d = an + bm;
        // Guard against pathological O(D^2) memory on huge unrelated files (>4096 edit distance).
        if max_d <= 8192 {
            let offset = max_d as isize;
            let mut v = vec![0usize; 2 * max_d + 1];
            let mut trace: Vec<Vec<usize>> = Vec::new();
            let mut found_d = max_d;

            'outer: for d in 0..=max_d {
                trace.push(v.clone());
                let d_i = d as isize;
                let mut k = -d_i;
                while k <= d_i {
                    let idx = (k + offset) as usize;
                    let mut x = if k == -d_i
                        || (k != d_i && v[(k - 1 + offset) as usize] < v[(k + 1 + offset) as usize])
                    {
                        v[(k + 1 + offset) as usize]
                    } else {
                        v[(k - 1 + offset) as usize] + 1
                    };
                    let mut y = (x as isize - k) as usize;
                    while x < an && y < bm && a[x] == b[y] {
                        x += 1;
                        y += 1;
                    }
                    v[idx] = x;
                    if x >= an && y >= bm {
                        found_d = d;
                        break 'outer;
                    }
                    k += 2;
                }
            }

            // Backtrack trace to extract matched diagonal pairs.
            let mut mid_matches = Vec::new();
            let mut x = an;
            let mut y = bm;
            for d in (0..=found_d).rev() {
                let v_prev = &trace[d];
                let d_i = d as isize;
                let k = x as isize - y as isize;
                let prev_k = if d == 0 {
                    0
                } else if k == -d_i
                    || (k != d_i
                        && v_prev[(k - 1 + offset) as usize] < v_prev[(k + 1 + offset) as usize])
                {
                    k + 1
                } else {
                    k - 1
                };
                let prev_x = if d == 0 {
                    0
                } else {
                    v_prev[(prev_k + offset) as usize]
                };
                let prev_y = if d == 0 {
                    0
                } else {
                    (prev_x as isize - prev_k) as usize
                };

                while x > prev_x && y > prev_y {
                    x -= 1;
                    y -= 1;
                    mid_matches.push((prefix + x, prefix + y));
                }
                if d > 0 {
                    x = prev_x;
                    y = prev_y;
                }
            }
            mid_matches.reverse();
            anchors.extend(mid_matches);
        } else {
            // Patience-like unique-line anchor fallback for massive files.
            let mut counts_a: std::collections::HashMap<&str, (usize, usize)> =
                std::collections::HashMap::new();
            for (i, &line) in a.iter().enumerate() {
                let entry = counts_a.entry(line).or_insert((0, i));
                entry.0 += 1;
            }
            let mut counts_b: std::collections::HashMap<&str, (usize, usize)> =
                std::collections::HashMap::new();
            for (j, &line) in b.iter().enumerate() {
                let entry = counts_b.entry(line).or_insert((0, j));
                entry.0 += 1;
            }
            let mut pairs: Vec<(usize, usize)> = counts_a
                .into_iter()
                .filter(|(_, (ca, _))| *ca == 1)
                .filter_map(|(line, (_, ia))| {
                    counts_b
                        .get(line)
                        .filter(|(cb, _)| *cb == 1)
                        .map(|(_, ib)| (ia, *ib))
                })
                .collect();
            pairs.sort_by_key(|&(ia, _)| ia);
            // Longest increasing subsequence on `ib`.
            let mut tails: Vec<usize> = Vec::new();
            let mut prev_idx = vec![usize::MAX; pairs.len()];
            for i in 0..pairs.len() {
                let ib = pairs[i].1;
                let pos = tails.partition_point(|&ti| pairs[ti].1 < ib);
                if pos > 0 {
                    prev_idx[i] = tails[pos - 1];
                }
                if pos == tails.len() {
                    tails.push(i);
                } else {
                    tails[pos] = i;
                }
            }
            let mut lis = Vec::new();
            if let Some(&last) = tails.last() {
                let mut cur = last;
                while cur != usize::MAX {
                    let (ia, ib) = pairs[cur];
                    lis.push((prefix + ia, prefix + ib));
                    cur = prev_idx[cur];
                }
                lis.reverse();
            }
            anchors.extend(lis);
        }
    }

    for i in 0..suffix {
        anchors.push((n - suffix + i, m - suffix + i));
    }
    anchors
}

fn diff_to_spans<'a>(base: &[&'a str], side: &[&'a str]) -> Vec<DiffSpan> {
    let matches = myers_matches(base, side);
    let mut spans = Vec::new();
    let mut bi = 0usize;
    let mut si = 0usize;

    for (mb, ms) in matches {
        if mb > bi || ms > si {
            spans.push(DiffSpan {
                base_start: bi,
                base_end: mb,
                side_start: si,
                side_end: ms,
            });
        }
        bi = mb + 1;
        si = ms + 1;
    }
    if bi < base.len() || si < side.len() {
        spans.push(DiffSpan {
            base_start: bi,
            base_end: base.len(),
            side_start: si,
            side_end: side.len(),
        });
    }
    spans
}

fn join_lines(lines: &[&str]) -> String {
    let mut out = String::new();
    for line in lines {
        out.push_str(line);
    }
    out
}

fn ensure_trailing_newline(out: &mut String) {
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
}

/// Performs a pure-Rust 3-way merge of `local` and `remote` against `base`.
///
/// Rules:
/// - Identical `local` and `remote` -> clean with `local`.
/// - Only one side changed a base region -> clean with that side's change.
/// - Both sides made the exact same change to an overlapping region -> clean.
/// - Overlapping divergent changes -> emits diff3 conflict markers and a `ConflictHunk`.
pub fn merge_three_way(base: &str, local: &str, remote: &str) -> Merge3Result {
    if local == remote {
        return Merge3Result {
            merged_text: local.to_owned(),
            clean: true,
            hunks: Vec::new(),
            conflict_markers: None,
        };
    }
    if local == base {
        return Merge3Result {
            merged_text: remote.to_owned(),
            clean: true,
            hunks: Vec::new(),
            conflict_markers: None,
        };
    }
    if remote == base {
        return Merge3Result {
            merged_text: local.to_owned(),
            clean: true,
            hunks: Vec::new(),
            conflict_markers: None,
        };
    }

    let base_lines = split_lines_lossless(base);
    let local_lines = split_lines_lossless(local);
    let remote_lines = split_lines_lossless(remote);

    let local_spans = diff_to_spans(&base_lines, &local_lines);
    let remote_spans = diff_to_spans(&base_lines, &remote_lines);

    // Map each base index i -> corresponding side index for untouched lines using spans.
    let mut out = String::new();
    let mut hunks = Vec::new();
    let mut li = 0usize;
    let mut ri = 0usize;
    let mut base_pos = 0usize;

    while li < local_spans.len() || ri < remote_spans.len() {
        let next_l = local_spans.get(li);
        let next_r = remote_spans.get(ri);

        // Find the earliest starting span.
        let start = match (next_l, next_r) {
            (Some(l), Some(r)) => l.base_start.min(r.base_start),
            (Some(l), None) => l.base_start,
            (None, Some(r)) => r.base_start,
            (None, None) => break,
        };

        // Emit unchanged base lines before `start`.
        if start > base_pos {
            out.push_str(&join_lines(&base_lines[base_pos..start]));
        }

        // Check if only local starts before remote ends/starts with no overlap.
        let take_local_only = match (next_l, next_r) {
            (Some(l), None) => {
                let _ = l;
                true
            }
            (Some(l), Some(r)) => {
                // Non-overlapping: local finishes strictly before remote starts,
                // OR local is an insertion strictly before remote starts.
                l.base_end < r.base_start
                    || (l.base_start == l.base_end && l.base_start < r.base_start)
            }
            _ => false,
        };
        if take_local_only {
            let l = &local_spans[li];
            out.push_str(&join_lines(&local_lines[l.side_start..l.side_end]));
            base_pos = l.base_end;
            li += 1;
            continue;
        }

        let take_remote_only = match (next_l, next_r) {
            (None, Some(_)) => true,
            (Some(l), Some(r)) => {
                r.base_end < l.base_start
                    || (r.base_start == r.base_end && r.base_start < l.base_start)
            }
            _ => false,
        };
        if take_remote_only {
            let r = &remote_spans[ri];
            out.push_str(&join_lines(&remote_lines[r.side_start..r.side_end]));
            base_pos = r.base_end;
            ri += 1;
            continue;
        }

        // Overlapping / touching spans from both sides: grow a maximal conflicting cluster.
        let cluster_base_start = start;
        let mut cluster_base_end = start;
        let l_start_idx = li;
        let r_start_idx = ri;

        // Seed cluster end from whichever span(s) begin at `start`.
        if li < local_spans.len() && local_spans[li].base_start == start {
            cluster_base_end = cluster_base_end.max(local_spans[li].base_end);
            li += 1;
        }
        if ri < remote_spans.len() && remote_spans[ri].base_start == start {
            cluster_base_end = cluster_base_end.max(remote_spans[ri].base_end);
            ri += 1;
        }

        loop {
            let mut grew = false;
            while li < local_spans.len() && local_spans[li].base_start <= cluster_base_end {
                // Touching pure insertion at cluster_base_end only merges if cluster_base_end == cluster_base_start
                if local_spans[li].base_start == cluster_base_end
                    && cluster_base_end > cluster_base_start
                    && local_spans[li].base_end > cluster_base_end
                {
                    // Adjacent edit without shared deleted base line does not conflict if previous
                    // edits ended cleanly before it — break unless another span already crossed it.
                    break;
                }
                if local_spans[li].base_start < cluster_base_end
                    || local_spans[li].base_start == cluster_base_start
                {
                    cluster_base_end = cluster_base_end.max(local_spans[li].base_end);
                    li += 1;
                    grew = true;
                } else {
                    break;
                }
            }
            while ri < remote_spans.len() && remote_spans[ri].base_start <= cluster_base_end {
                if remote_spans[ri].base_start == cluster_base_end
                    && cluster_base_end > cluster_base_start
                    && remote_spans[ri].base_end > cluster_base_end
                {
                    break;
                }
                if remote_spans[ri].base_start < cluster_base_end
                    || remote_spans[ri].base_start == cluster_base_start
                {
                    cluster_base_end = cluster_base_end.max(remote_spans[ri].base_end);
                    ri += 1;
                    grew = true;
                } else {
                    break;
                }
            }
            if !grew {
                break;
            }
        }

        // Reconstruct local & remote slices corresponding to `base[cluster_base_start..cluster_base_end]`.
        let (local_slice_start, local_slice_end, local_text) = reconstruct_side_slice(
            &base_lines,
            &local_lines,
            &local_spans[l_start_idx..li],
            cluster_base_start,
            cluster_base_end,
            &local_spans[..l_start_idx],
        );
        let (remote_slice_start, remote_slice_end, remote_text) = reconstruct_side_slice(
            &base_lines,
            &remote_lines,
            &remote_spans[r_start_idx..ri],
            cluster_base_start,
            cluster_base_end,
            &remote_spans[..r_start_idx],
        );
        let base_text = join_lines(&base_lines[cluster_base_start..cluster_base_end]);

        if local_text == remote_text {
            out.push_str(&local_text);
        } else if local_text == base_text {
            out.push_str(&remote_text);
        } else if remote_text == base_text {
            out.push_str(&local_text);
        } else {
            hunks.push(ConflictHunk {
                base_start: cluster_base_start + 1,
                base_len: cluster_base_end - cluster_base_start,
                local_start: local_slice_start + 1,
                local_len: local_slice_end - local_slice_start,
                remote_start: remote_slice_start + 1,
                remote_len: remote_slice_end - remote_slice_start,
                base: base_text.clone(),
                local: local_text.clone(),
                remote: remote_text.clone(),
            });
            ensure_trailing_newline(&mut out);
            out.push_str("<<<<<<< Local\n");
            out.push_str(&local_text);
            ensure_trailing_newline(&mut out);
            out.push_str("||||||| Base\n");
            out.push_str(&base_text);
            ensure_trailing_newline(&mut out);
            out.push_str("=======\n");
            out.push_str(&remote_text);
            ensure_trailing_newline(&mut out);
            out.push_str(">>>>>>> Remote\n");
        }
        base_pos = cluster_base_end;
    }

    if base_pos < base_lines.len() {
        out.push_str(&join_lines(&base_lines[base_pos..]));
    }

    let clean = hunks.is_empty();
    let conflict_markers = if clean { None } else { Some(out.clone()) };
    Merge3Result {
        merged_text: out,
        clean,
        hunks,
        conflict_markers,
    }
}

fn reconstruct_side_slice(
    base_lines: &[&str],
    side_lines: &[&str],
    cluster_spans: &[DiffSpan],
    cluster_base_start: usize,
    cluster_base_end: usize,
    prior_spans: &[DiffSpan],
) -> (usize, usize, String) {
    // Compute side coordinate for `cluster_base_start` using the last prior span.
    let side_start = match prior_spans.last() {
        Some(prev) => prev.side_end + (cluster_base_start - prev.base_end),
        None => cluster_base_start,
    };

    let mut text = String::new();
    let mut b_cur = cluster_base_start;
    let mut s_cur = side_start;
    for sp in cluster_spans {
        if sp.base_start > b_cur {
            text.push_str(&join_lines(&base_lines[b_cur..sp.base_start]));
        }
        text.push_str(&join_lines(&side_lines[sp.side_start..sp.side_end]));
        b_cur = sp.base_end;
        s_cur = sp.side_end;
    }
    if cluster_base_end > b_cur {
        let delta = cluster_base_end - b_cur;
        text.push_str(&join_lines(&base_lines[b_cur..cluster_base_end]));
        s_cur += delta;
    }
    (side_start, s_cur, text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_overlapping_edits_merge_cleanly() {
        // Matches V4 §2 example: local edits prompt text, remote edits retry count 2 -> 4.
        let base = "const msg = \"old prompt\";\nconst x = 1;\nconst retries = 2;\n";
        let local = "const msg = \"new prompt\";\nconst x = 1;\nconst retries = 2;\n";
        let remote = "const msg = \"old prompt\";\nconst x = 1;\nconst retries = 4;\n";

        let res = merge_three_way(base, local, remote);
        assert!(res.clean);
        assert!(res.hunks.is_empty());
        assert!(res.conflict_markers.is_none());
        assert_eq!(
            res.merged_text,
            "const msg = \"new prompt\";\nconst x = 1;\nconst retries = 4;\n"
        );
    }

    #[test]
    fn same_line_conflict_emits_diff3_markers_and_structured_hunk() {
        // Matches V4 §2 example: base 2, local 3, remote 4.
        let base = "header\nconst retries = 2;\nfooter\n";
        let local = "header\nconst retries = 3;\nfooter\n";
        let remote = "header\nconst retries = 4;\nfooter\n";

        let res = merge_three_way(base, local, remote);
        assert!(!res.clean);
        assert_eq!(res.hunks.len(), 1);
        let h = &res.hunks[0];
        assert_eq!(h.base, "const retries = 2;\n");
        assert_eq!(h.local, "const retries = 3;\n");
        assert_eq!(h.remote, "const retries = 4;\n");
        let markers = res.conflict_markers.as_deref().unwrap();
        assert!(markers.contains("<<<<<<< Local\nconst retries = 3;\n"));
        assert!(markers.contains("||||||| Base\nconst retries = 2;\n"));
        assert!(markers.contains("=======\nconst retries = 4;\n>>>>>>> Remote\n"));
        assert!(markers.starts_with("header\n"));
        assert!(markers.ends_with("footer\n"));
    }

    #[test]
    fn identical_concurrent_edits_converge_without_conflict() {
        let base = "a\nb\nc\n";
        let local = "a\nB\nc\n";
        let remote = "a\nB\nc\n";
        let res = merge_three_way(base, local, remote);
        assert!(res.clean);
        assert_eq!(res.merged_text, "a\nB\nc\n");
    }

    #[test]
    fn adjacent_and_multiline_insertions_handle_eof_without_trailing_newline() {
        let base = "line1\nline2\nline3";
        let local = "line0\nline1\nline2\nline3";
        let remote = "line1\nline2\nline3\nline4";
        let res = merge_three_way(base, local, remote);
        assert!(res.clean);
        assert_eq!(res.merged_text, "line0\nline1\nline2\nline3\nline4");
    }
}
