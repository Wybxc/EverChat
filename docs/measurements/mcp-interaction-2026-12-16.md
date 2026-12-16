# MCP interaction efficiency measurements (2026-12-16)

Baseline branch before this change: `feat/mcp-interaction-efficiency` parent `82763c6`.

## Interface sizes (measured locally through Streamable HTTP + in-memory auth)

Before = `82763c6` baseline; After = this branch. Bytes are `Buffer.byteLength(JSON.stringify(...))` from the same client/harness.

| Metric                                            |                Before |  After |            Delta |
| ------------------------------------------------- | --------------------: | -----: | ---------------: |
| `tools/list` JSON bytes (14 tools)                |                90,477 | 58,508 | -31,969 (-35.3%) |
| └ tool descriptions                               |                 4,024 |  5,648 |  +1,624 (+40.4%) |
| └ input schemas                                   |                10,483 | 11,292 |     +809 (+7.7%) |
| └ output schemas                                  |                73,694 | 39,288 | -34,406 (-46.7%) |
| `everchat_help({})` JSON bytes (default)          |                31,983 |  8,399 | -23,584 (-73.7%) |
| `everchat_help({includeSchemas:true})` JSON bytes | n/a (always included) | 38,450 |                - |
| Server instructions (initialize result)           |                     0 |  1,181 |           +1,181 |

The output-schema reduction is dominated by the shared `RunResult` schema used by `chat`, `run_get` and `run_cancel`: `chat` 18,895→9,131, `run_get` 15,316→5,207, `run_cancel` 14,889→1,098. The largest per-tool increases are deliberate new self-description/params (e.g. `conversation_read` +282, `conversation_export` +294, `models_list` +259, `conversations_list` +197); `run_context_get` grows 7,029→7,399 because provider response metadata moved there from the default run result.

Structural changes that reduce per-call payload regardless of exact baseline size:

- Default `RunResult` removes full `context` receipt summary, `providerResponse`, usage `dimensions`, and detailed progress timestamps; detailed data stays available via `everchat_run_context_get` / `everchat_run_usage_get`.
- Default output page budget increased from 8,192 to 16,384 UTF-16 units (up to 65,536), coordinating server-side bounded concatenation across 4,096-character internal chunks.
- Wait loop uses a lightweight status query (`mcpRunState`) and constructs full status only once after waiting; `mcpPage` no longer builds full receipts/usage.
- `run_cancel` returns a compact result instead of a full run result with output paging.
- Tool JSON schemas are converted once per Worker module load instead of once per request; help schemas are precomputed at module load.

No live host (Codex/ChatGPT) latency or production Worker CPU measurements were run in this environment; host wait behavior should be validated after deployment, and `RUN_WAIT_MAX_MS` is a tunable constant.
