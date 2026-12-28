---
"@tuvren/runtime": patch
"@tuvren/sdk": patch
---

Turns now stay within their wall-clock limit from their first hook until an outcome is reached, and approvals, handoffs and takeovers resume without losing or repeating completed calls of the model.

- `maxWallClockMs` covers startup hooks and the time spent waiting for an approval in the same runtime. An expired turn never runs an approved tool, and it settles with `execution_bound_exceeded` even when a runner, tool or hook ignores the abort. Late results and events are dropped, and the branch can be used again at once. Once a turn has reached its outcome in time, the limit no longer applies to `afterTurn` cleanup, and a runtime that takes over a turn starts a new limit; both are as before.
- After an approval gate in a sequential batch, the remaining calls run in order, each under its own policy and approval checks, also across repeated pauses and when another runtime takes over an expired run. Completed calls that the model requested are not repeated. A result that middleware passes along with an approval request is stored only for a call that has neither a result nor a decision yet; after another runtime takes over, only for the calls the model requested. If one approval request covers several calls, those are carried out first, as before. A call that was approved or edited runs in its configured sandbox.
- A tool middleware's `next()` is rejected once that middleware has returned, thrown or timed out.
- The server rate limit of the agent that starts a turn applies to the whole segment, including after a handoff. A call that goes through its own admission is charged once, before either kind of approval, and not again for approval or retry.
- A fresh `turn.start` no longer has an own `resumedFrom` property. A resumed one carries the pause checkpoint, live and over SSE.
- The first late `events()` pull on a finished orchestration handle ends instead of waiting, and `allEvents()` keeps delivering a descendant's events until its whole subtree has finished.
- Finishing a turn no longer reads message bodies that nothing consumes. Unless an `afterTurn` hook needs the content, a body lost or erased after the last iteration therefore fails the next turn that needs it, not the turn that is finishing.
- When another runtime takes over an open tool batch, a context policy or a `beforeIteration` plan can no longer lose the results of the calls the model requested. Replacing a result with a shorter one still works; a rewrite that would break up the batch is not applied.
- A turn that notices it has lost its branch to another runtime stops before hooks, policies or the runner see the other turn's context, and does not restore its own earlier state over it.
