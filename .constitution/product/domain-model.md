## 7. Conceptual Diagrams (Mermaid)

### 7.1 System Context

```mermaid
C4Context
title System Context
Person(builder, "Runtime Integrator", "Builds agentic products on top of Tuvren")
Person(approver, "Human Approver", "Reviews sensitive actions when approval is required")
Person(operator, "Reference-Host Operator", "Drives the reference host interactively or headlessly for demos, tests, and replays")
System(runtime, "Tuvren", "Embeddable stateful agent runtime kernel plus framework with curated host-facing SDK")
System_Ext(host, "Host Application", "API, UI, CLI, editor, or service embedding Tuvren")
System_Ext(modelProviders, "Model Providers", "Generate responses and tool-call intents")
System_Ext(externalTools, "External Tools and Systems", "Operations invoked by the runtime")
System_Ext(mcpServers, "External MCP Servers", "Advertise tools consumed by the runtime over stdio or HTTP/SSE")
System_Ext(observability, "Observability Tooling", "Consumes exported operational telemetry for monitoring, postmortems, and incident response")
System_Ext(clientEndpoints, "Client Endpoints", "Browser extensions, desktop apps, or device agents that execute leased client-side capabilities")

Rel(builder, runtime, "Configures agents, capabilities, tool surfaces, bindings, policies, and embeddings through the curated SDK")
Rel(host, runtime, "Starts turns, awaits results, consumes events, lists threads and branches, replays history, injects steering, resolves approvals")
Rel(approver, host, "Approves, edits, or rejects pending actions")
Rel(operator, host, "Drives reference host interactively or headlessly; captures and replays transcripts")
Rel(runtime, modelProviders, "Sends prompts, enables and configures provider-native tools, receives model outputs and provider-tool events")
Rel(runtime, externalTools, "Executes Tuvren-server tool actions and records results")
Rel(runtime, mcpServers, "Connects as an MCP client; the MCP binding's execution class depends on who invokes the server")
Rel(runtime, clientEndpoints, "Leases and dispatches client-side capability invocations; records client-reported results")
Rel(runtime, observability, "Exports operational telemetry in a vendor-neutral format")
```

### 7.2 Data Funnels

```mermaid
flowchart LR
  exec["Runtime execution<br/>(one turn)"] --> cf["Content Funnel<br/>session-critical durable state"]
  exec --> tf["Telemetry Funnel<br/>operational metadata"]
  cf --> routing{"Funnel Routing<br/>host construction-time choice"}
  tf --> routing
  routing --> tenant[("Tenant-owned store")]
  routing --> central[("Centralized telemetry store")]
  routing --> unified[("Unified single store")]
```

Both funnels originate at the same execution; only the content funnel is load-bearing for correctness, continuity, and recovery. The routing node is a host decision — split, unified, or mixed substrates — never a runtime fork.

### 7.3 Domain Model

```mermaid
classDiagram
class Thread
class Branch
class Turn
class Run
class TurnNode
class TurnTree
class TuvrenMessage
class ContextManifest
class ApprovalRequest
class AgentConfig
class WorkerExecution
class Handoff
class ExecutionHandle
class ExecutionResult
class DurableReadSurface
class ToolSource
class McpToolSource

Thread "1" --> "*" Branch : contains
Branch "1" --> "*" Turn : hosts
Turn "1" --> "*" Run : served by
Branch "1" --> "*" TurnNode : advances through
TurnNode "1" --> "1" TurnTree : captures
TurnTree "1" --> "*" TuvrenMessage : exposes active messages
TurnTree "1" --> "1" ContextManifest : summarizes active context
Run --> "0..1" ApprovalRequest : may pause for
Run --> "0..1" AgentConfig : executes with
Run --> "0..*" WorkerExecution : may delegate
Run --> "0..1" Handoff : may transfer control through
ExecutionHandle --> "0..1" ExecutionResult : resolves to on terminal phase
DurableReadSurface --> "*" Thread : enumerates
DurableReadSurface --> "*" Branch : enumerates inside a thread
DurableReadSurface --> "*" TurnNode : reads state at
DurableReadSurface --> "*" TuvrenMessage : reads on a branch
ToolSource <|-- McpToolSource
AgentConfig --> "*" ToolSource : draws tools from
class ToolSurface
class Capability
class ExecutionClass
class Binding
class Endpoint
class CapabilityPolicy
class CapabilityObservation
ToolSurface "1" --> "1" Capability : presents
ToolSource --> "*" Capability : contributes
Capability "1" --> "0..1" Binding : has one active route per configuration
Binding "1" --> "1" ExecutionClass : owned by
Binding "1" --> "1" Endpoint : targets
Binding "1" --> "1" CapabilityObservation : bounded by
CapabilityPolicy --> "*" ToolSurface : gates exposure of
CapabilityPolicy --> "*" Binding : gates invocation of
```



## Domain rules

The product must preserve a clear separation between low-level runtime mechanism and higher-level agent policy; the canonical runtime language must remain provider-neutral; history-preserving correction must be preferred over destructive overwrite; active-context reshaping must never imply that prior committed history ceased to exist; future implementation languages must prove parity against shared semantic assets rather than reinterpret the product independently; the first-party reference host must consume only the same host-facing SDK boundary that downstream hosts use; and the runtime must not collapse provider-native, provider-mediated, server-side, and client-side execution into one tool abstraction, keeping the model-facing tool surface distinct from the underlying capability.
