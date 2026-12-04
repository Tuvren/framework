# OD-31 owner ruling

On December 4, 2026, the framework owner chose stable invariant identifiers in the realtime discussion about unblocking EPIC-DN. The owner selected “define the allowed IDs in the kernel contract and expose them as error codes at the TypeScript backend boundary.”

The operation catalogue will identify which invariant rejection codes each affected backend write and transaction commit can report. The TypeScript `RuntimeBackend` reports that identifier in the rejection's `code`. A backend can retain native diagnostics for debugging. The testkit uses the identifier to determine whether the targeted rejection occurred.

The existing matcher accepts exact invariant identifiers as well as first-party suffixes and aliases. The ruling gives all TypeScript backend authors one documented contract and keeps control activation in the shared testkit. [Current matcher](../../typescript/kernel/testkit/src/lib/kernel-mutants-backend-spi-invariants.ts)

The technical specification records the contract. EPIC-DN schedules its implementation before the packed-consumer smoke test and the backend author guide. [EPIC-DN](../tasks/epics/EPIC-DN-publish-backend-testkit.yaml)
