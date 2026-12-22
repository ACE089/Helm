//! Monotonic backend timing trackers for computing accurate model decode speed (TPS).
//!
//! All timestamps come from `std::time::Instant` on the Rust IO task at the exact moment
//! each protocol frame arrives, avoiding frontend frame-batching jitter and wall-clock skew.

use std::time::Instant;

use serde_json::Value;

/// Minimum generated tokens required before reporting decode speed.
/// Very short replies (1-7 tokens) are dominated by packet/framing jitter.
const MIN_OUTPUT_TOKENS: u64 = 8;

/// Minimum elapsed decode window (ms) required before reporting decode speed.
/// Filters out buffered single-burst responses from proxies that flush SSE all at once.
const MIN_DURATION_MS: u64 = 150;

/// Upper sanity cap (tokens/sec) to discard burst-buffered anomalies.
const MAX_SANE_TPS: f64 = 2_500.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TpsSample {
    pub output_tokens: u64,
    pub duration_ms: u64,
}

fn validate_sample(output_tokens: u64, duration_ms: u64) -> Option<TpsSample> {
    if output_tokens < MIN_OUTPUT_TOKENS || duration_ms < MIN_DURATION_MS {
        return None;
    }
    let tps = (output_tokens as f64) * 1000.0 / (duration_ms as f64);
    if !tps.is_finite() || tps <= 0.0 || tps > MAX_SANE_TPS {
        return None;
    }
    Some(TpsSample {
        output_tokens,
        duration_ms,
    })
}

/// Per-LLM-call decode tracker for Claude Code `stream-json --include-partial-messages`.
///
/// Tracks `first content_block_delta` (or `message_start`) -> `message_delta`, which isolates
/// pure model decode time per API call and excludes TTFT, tool execution, and approval waits.
#[derive(Debug, Default)]
pub(crate) struct ClaudeTpsTracker {
    message_start_at: Option<Instant>,
    first_delta_at: Option<Instant>,
    delta_count: u32,
    emitted: bool,
}

impl ClaudeTpsTracker {
    pub(crate) fn reset(&mut self) {
        self.message_start_at = None;
        self.first_delta_at = None;
        self.delta_count = 0;
        self.emitted = false;
    }

    pub(crate) fn observe(&mut self, message: &Value, now: Instant) -> Option<TpsSample> {
        // Ignore subagent / sidechain traffic; only track main conversation generation.
        if message.get("parent_tool_use_id").is_some_and(|v| !v.is_null())
            || message.get("isSidechain").and_then(Value::as_bool) == Some(true)
        {
            return None;
        }
        match message.get("type").and_then(Value::as_str) {
            Some("stream_event") => {
                let event = message.get("event")?;
                match event.get("type").and_then(Value::as_str) {
                    Some("message_start") => {
                        self.message_start_at = Some(now);
                        self.first_delta_at = None;
                        self.delta_count = 0;
                        self.emitted = false;
                        None
                    }
                    Some("content_block_delta") => {
                        if self.first_delta_at.is_none() {
                            self.first_delta_at = Some(now);
                        }
                        self.delta_count = self.delta_count.saturating_add(1);
                        None
                    }
                    Some("message_delta") => {
                        if self.emitted || self.delta_count < 2 {
                            return None;
                        }
                        let output_tokens = event
                            .pointer("/usage/output_tokens")
                            .and_then(Value::as_u64)?;
                        let start = self.first_delta_at.or(self.message_start_at)?;
                        let duration_ms = now.saturating_duration_since(start).as_millis() as u64;
                        self.emitted = true;
                        validate_sample(output_tokens, duration_ms)
                    }
                    Some("message_stop") => {
                        self.reset();
                        None
                    }
                    _ => None,
                }
            }
            Some("result") => {
                self.reset();
                None
            }
            _ => None,
        }
    }
}

/// Per-LLM-call decode tracker for Codex `app-server` turns.
///
/// Anchors on the first model-output item/delta (`reasoning` / `agentMessage` / `plan`) and
/// ends at `thread/tokenUsage/updated` (or first tool start if earlier), keeping tool
/// execution and user approval waits out of the decode window.
#[derive(Debug, Default)]
pub(crate) struct CodexTpsTracker {
    call_start_at: Option<Instant>,
    tool_started_at: Option<Instant>,
    output_events: u32,
}

impl CodexTpsTracker {
    pub(crate) fn reset(&mut self) {
        self.call_start_at = None;
        self.tool_started_at = None;
        self.output_events = 0;
    }

    pub(crate) fn on_output_delta(&mut self, now: Instant) {
        if self.call_start_at.is_none() {
            self.call_start_at = Some(now);
        }
        self.output_events = self.output_events.saturating_add(1);
    }

    pub(crate) fn on_item(&mut self, item_type: &str, completed: bool, now: Instant) {
        match item_type {
            "reasoning" | "agentMessage" | "plan" => {
                if !completed {
                    if self.call_start_at.is_none() {
                        self.call_start_at = Some(now);
                    }
                } else if self.call_start_at.is_some() {
                    self.output_events = self.output_events.saturating_add(1);
                }
            }
            "commandExecution"
            | "fileChange"
            | "mcpToolCall"
            | "dynamicToolCall"
            | "collabAgentToolCall"
            | "webSearch"
            | "imageView" => {
                if !completed && self.call_start_at.is_some() && self.tool_started_at.is_none() {
                    self.tool_started_at = Some(now);
                }
            }
            _ => {}
        }
    }

    pub(crate) fn on_token_usage(&mut self, output_tokens: u64, now: Instant) -> Option<TpsSample> {
        let sample = if let Some(start) = self.call_start_at {
            if self.output_events > 0 {
                let end = self.tool_started_at.unwrap_or(now);
                let duration_ms = end.saturating_duration_since(start).as_millis() as u64;
                validate_sample(output_tokens, duration_ms)
            } else {
                None
            }
        } else {
            None
        };
        self.reset();
        sample
    }
}

/// Active-decode segment accumulator for ACP harnesses (Antigravity, Pi, OpenCode, plugins).
///
/// Accumulates only active streaming spans (`agent_thought_chunk` / `agent_message_chunk`),
/// closing the active span whenever a tool call or user prompt begins so tool execution and
/// approval wait time are excluded from the reported decode speed.
#[derive(Debug, Default)]
pub(crate) struct AcpTpsTracker {
    seg_start: Option<Instant>,
    seg_last: Option<Instant>,
    seg_chunks: u32,
    active_decode_ms: u64,
    emitted_in_turn: bool,
}

impl AcpTpsTracker {
    pub(crate) fn reset(&mut self) {
        self.seg_start = None;
        self.seg_last = None;
        self.seg_chunks = 0;
        self.active_decode_ms = 0;
        self.emitted_in_turn = false;
    }

    fn close_segment(&mut self) {
        if let (Some(start), Some(last)) = (self.seg_start.take(), self.seg_last.take()) {
            if self.seg_chunks >= 2 {
                let delta = last.saturating_duration_since(start).as_millis() as u64;
                self.active_decode_ms = self.active_decode_ms.saturating_add(delta);
            }
        }
        self.seg_chunks = 0;
    }

    pub(crate) fn on_pause(&mut self) {
        self.close_segment();
    }

    pub(crate) fn on_update(&mut self, update: &Value, now: Instant) -> Option<TpsSample> {
        match update.get("sessionUpdate").and_then(Value::as_str) {
            Some("agent_message_chunk" | "agent_thought_chunk") => {
                let non_empty = update
                    .pointer("/content/text")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty());
                if non_empty {
                    if self.seg_start.is_none() {
                        self.seg_start = Some(now);
                    }
                    self.seg_last = Some(now);
                    self.seg_chunks = self.seg_chunks.saturating_add(1);
                }
                None
            }
            Some("tool_call" | "tool_call_update") => {
                self.close_segment();
                None
            }
            Some("token_usage") => {
                self.close_segment();
                let usage = update.get("usage")?;
                let output_tokens = usage
                    .get("output")
                    .or_else(|| usage.get("outputTokens"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let duration_ms = self.active_decode_ms;
                self.active_decode_ms = 0;
                if let Some(sample) = validate_sample(output_tokens, duration_ms) {
                    self.emitted_in_turn = true;
                    Some(sample)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    pub(crate) fn on_turn_end(&mut self, usage: Option<&Value>) -> Option<TpsSample> {
        self.close_segment();
        let emitted_already = self.emitted_in_turn;
        let duration_ms = self.active_decode_ms;
        self.reset();
        if emitted_already {
            return None;
        }
        let u = usage?;
        let output = u.get("outputTokens").and_then(Value::as_u64).unwrap_or(0);
        let thought = u.get("thoughtTokens").and_then(Value::as_u64).unwrap_or(0);
        // `thoughtTokens` is a subset of `outputTokens` when both are reported; fall back
        // to `thoughtTokens` only when `outputTokens` is absent/zero.
        let output_tokens = if output > 0 { output } else { thought };
        validate_sample(output_tokens, duration_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn claude_tracker_measures_pure_decode_per_call_and_ignores_tool_wait() {
        let t0 = Instant::now();
        let mut tracker = ClaudeTpsTracker::default();

        // Call 1: TTFT 2s before first delta, then 200 tokens streamed over 2.5s -> 80 tok/s
        assert_eq!(
            tracker.observe(
                &json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"m1","usage":{"output_tokens":1}}}}),
                t0
            ),
            None
        );
        assert_eq!(
            tracker.observe(
                &json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}}),
                t0 + Duration::from_millis(2000)
            ),
            None
        );
        assert_eq!(
            tracker.observe(
                &json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":" there"}}}),
                t0 + Duration::from_millis(4400)
            ),
            None
        );
        let s1 = tracker.observe(
            &json!({"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":200}}}),
            t0 + Duration::from_millis(4500),
        );
        assert_eq!(
            s1,
            Some(TpsSample {
                output_tokens: 200,
                duration_ms: 2500
            })
        );
        tracker.observe(
            &json!({"type":"stream_event","event":{"type":"message_stop"}}),
            t0 + Duration::from_millis(4510),
        );

        // 30s tool execution gap, then Call 2: 120 tokens over 1.2s -> 100 tok/s
        let t2 = t0 + Duration::from_secs(35);
        tracker.observe(
            &json!({"type":"stream_event","event":{"type":"message_start"}}),
            t2,
        );
        tracker.observe(
            &json!({"type":"stream_event","event":{"type":"content_block_delta"}}),
            t2 + Duration::from_millis(500),
        );
        tracker.observe(
            &json!({"type":"stream_event","event":{"type":"content_block_delta"}}),
            t2 + Duration::from_millis(1680),
        );
        let s2 = tracker.observe(
            &json!({"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":120}}}),
            t2 + Duration::from_millis(1700),
        );
        assert_eq!(
            s2,
            Some(TpsSample {
                output_tokens: 120,
                duration_ms: 1200
            })
        );
    }

    #[test]
    fn claude_tracker_ignores_subagents_and_buffered_single_bursts() {
        let t0 = Instant::now();
        let mut tracker = ClaudeTpsTracker::default();

        // Subagent stream must never affect main tracker
        tracker.observe(
            &json!({"type":"stream_event","parent_tool_use_id":"tu1","event":{"type":"message_start"}}),
            t0,
        );
        tracker.observe(
            &json!({"type":"stream_event","parent_tool_use_id":"tu1","event":{"type":"content_block_delta"}}),
            t0 + Duration::from_millis(100),
        );
        tracker.observe(
            &json!({"type":"stream_event","parent_tool_use_id":"tu1","event":{"type":"content_block_delta"}}),
            t0 + Duration::from_millis(1100),
        );
        assert_eq!(
            tracker.observe(
                &json!({"type":"stream_event","parent_tool_use_id":"tu1","event":{"type":"message_delta","usage":{"output_tokens":100}}}),
                t0 + Duration::from_millis(1200)
            ),
            None
        );

        // Buffered burst (all chunks in 20ms) is rejected
        tracker.observe(&json!({"type":"stream_event","event":{"type":"message_start"}}), t0);
        tracker.observe(&json!({"type":"stream_event","event":{"type":"content_block_delta"}}), t0 + Duration::from_millis(5));
        tracker.observe(&json!({"type":"stream_event","event":{"type":"content_block_delta"}}), t0 + Duration::from_millis(15));
        assert_eq!(
            tracker.observe(
                &json!({"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":500}}}),
                t0 + Duration::from_millis(20)
            ),
            None
        );
    }

    #[test]
    fn codex_tracker_includes_reasoning_item_and_excludes_tool_execution() {
        let t0 = Instant::now();
        let mut tracker = CodexTpsTracker::default();

        // Reasoning starts at t0, streams a summary at t0+2s, tool starts at t0+3s,
        // token usage arrives late at t0+15s (after tool ran for 12s).
        tracker.on_item("reasoning", false, t0);
        tracker.on_output_delta(t0 + Duration::from_millis(2000));
        tracker.on_item("reasoning", true, t0 + Duration::from_millis(2900));
        tracker.on_item("commandExecution", false, t0 + Duration::from_millis(3000));
        let sample = tracker.on_token_usage(300, t0 + Duration::from_millis(15_000));
        assert_eq!(
            sample,
            Some(TpsSample {
                output_tokens: 300,
                duration_ms: 3000
            })
        );

        // Pure tool call with no reasoning/message output produces no misleading TPS
        tracker.on_item("commandExecution", false, t0 + Duration::from_millis(16_000));
        assert_eq!(tracker.on_token_usage(50, t0 + Duration::from_millis(17_000)), None);
    }

    #[test]
    fn acp_tracker_accumulates_active_decode_spans_across_tool_pauses() {
        let t0 = Instant::now();
        let mut tracker = AcpTpsTracker::default();

        // Segment 1: thought + text from t0+0s to t0+1.5s
        tracker.on_update(&json!({"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"think"}}), t0);
        tracker.on_update(&json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"step1"}}), t0 + Duration::from_millis(1500));
        // Tool pause for 10s
        tracker.on_update(&json!({"sessionUpdate":"tool_call","toolCallId":"t1"}), t0 + Duration::from_millis(1520));
        // Segment 2: text from t0+11.5s to t0+12.5s (1.0s)
        tracker.on_update(&json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done "}}), t0 + Duration::from_millis(11_500));
        tracker.on_update(&json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"now"}}), t0 + Duration::from_millis(12_500));

        // Total active decode = 1500 + 1000 = 2500ms; outputTokens = 250 (thoughtTokens is subset)
        let sample = tracker.on_turn_end(Some(&json!({"outputTokens": 250, "thoughtTokens": 80})));
        assert_eq!(
            sample,
            Some(TpsSample {
                output_tokens: 250,
                duration_ms: 2500
            })
        );
    }

    #[test]
    fn acp_tracker_emits_on_token_usage_without_double_reporting_at_turn_end() {
        let t0 = Instant::now();
        let mut tracker = AcpTpsTracker::default();

        tracker.on_update(&json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"a"}}), t0);
        tracker.on_update(&json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"b"}}), t0 + Duration::from_millis(1000));
        let s = tracker.on_update(&json!({"sessionUpdate":"token_usage","usage":{"output":80}}), t0 + Duration::from_millis(1010));
        assert_eq!(
            s,
            Some(TpsSample {
                output_tokens: 80,
                duration_ms: 1000
            })
        );
        assert_eq!(tracker.on_turn_end(Some(&json!({"outputTokens": 80}))), None);
    }
}
