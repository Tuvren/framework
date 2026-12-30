---
"@tuvren/kernel-protocol": minor
"@tuvren/backend-testkit": minor
---

Backends must record Turn creation order atomically within each Scope and Thread. Return Turns in that order from `turns.listByThread` and preserve it on updates. Equal timestamps and identifier order no longer determine which Turn can be a parent. The testkit checks tied timestamps and rejects invalid parent and head changes.

This is a breaking storage change. Upgrade the runtime and backends together. Backends must refuse to open incompatible history without modifying it. No migration can infer creation order from the previous timestamps and identifiers. The public Turn, repository write arguments and transport records keep their existing shapes.
