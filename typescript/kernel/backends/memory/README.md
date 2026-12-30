# @tuvren/backend-memory

Tuvren in-memory backend leaf: a non-durable store for tests, prototypes, and ephemeral sessions, constructed by the host and passed into createTuvren.

Install alongside [`@tuvren/core`](https://www.npmjs.com/package/@tuvren/core) and [`@tuvren/sdk`](https://www.npmjs.com/package/@tuvren/sdk); this package peer-depends on a single shared `@tuvren/core` instance (ADR-0037).

On Node.js or Bun, import `AsyncLocalStorage` from `node:async_hooks` and pass `createMemoryBackend({ asyncContext: new AsyncLocalStorage() })`. Construction requires tracking unless a portable host explicitly opts into `asyncContext: "limited"`. Limited mode expires settled handles and rejects synchronous nesting. It cannot prevent unrelated access to live handles or detect nesting after suspension. Never share live handles or await nested work in this mode.

See the [Tuvren framework repository](https://github.com/Tuvren/framework) for documentation and adopter onboarding.
