---
"@tuvren/stream-core": patch
"@tuvren/stream-sse": patch
"@tuvren/stream-agui": patch
"@tuvren/provider-bridge-ai-sdk": patch
"@tuvren/runner-react": patch
---

Streams and provider turns reach hosts faithfully in cases that used to stall, leak or lose data.

- **Streams:** three readers of a teed stream keep moving when slow readers free their slots one after the other. The SSE, AG-UI and sequencing projections release the stream they claimed when a consumer returns before the first read.
- **Reasoning:** streamed reasoning signatures are stored exactly, each on its own block, and are sent back unchanged in the next request. Screened diagnostics no longer replace them. A turn whose provider ends its reasoning after the text now completes, and the runner reports `reasoning.done` before the text starts.
- **Mediated MCP tools:** they work with the default OpenAI Responses model. A declaration allows only its own tool on the server, failed calls are marked as errors, and supplemental provider options can no longer change the server label, endpoint or allowed tools.
- **Provider-owned results:** the next request carries a stored result of a provider-owned call as plain assistant text instead of an unmatched tool result.
- **Structured output:** a stream may omit a requested document only after a completed client tool call, as in generate. A call that is marked as provider-executed only after its client start was streamed now fails the turn, and so does unfinished tool input when a stream ends early.

`@tuvren/runner-react` and `@tuvren/provider-bridge-ai-sdk` should be updated together, because reasoning continuity relies on both.
