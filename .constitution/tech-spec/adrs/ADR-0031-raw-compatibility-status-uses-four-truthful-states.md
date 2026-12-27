---
id: ADR-0031
status: accepted
date: 2026-06-12
certainty: assumed
assumption: "Migrated; the decision's ruling reference was not found in the status line."
---
### ADR-0031 Raw Compatibility Status Uses Four Truthful States

- **Status:** accepted
- **Context:** Treating unsupported or non-applicable suites as `pass`, especially with `applicableChecks === 0`, makes compatibility evidence overstate readiness and hides whether a suite actually exercised a boundary.
- **Decision:** **Observed (2026-12-27)** below and the [contracts companion](../contracts/README.md) give the operative definitions of `pass`, `fail`, `unsupported`, and `not_applicable`, including the rule for zero evaluated checks. They supersede all raw status definitions that follow in this historical decision. Raw compatibility status is exactly `pass`, `fail`, `unsupported`, or `not_applicable`. `pass` requires `applicableChecks > 0`, `failedChecks === 0`, and `passedChecks === applicableChecks`. `fail` means `failedChecks > 0`. `unsupported` means the suite is relevant to the implementation boundary but the implementation advertises no capabilities required by the suite. `not_applicable` means the suite does not target the implementation boundary, surface, or authority packet. `status: "pass"` with `applicableChecks === 0` is invalid.
- **Consequences:** Compatibility reporting must preserve the difference between "nothing to run because this implementation does not support the suite" and "the suite does not apply here." `reportStatus` may remain a presentation/classification field, but it must not contradict raw `status`.
- **Observed (2026-12-27):** The harness derives raw status from check counts, not from the set of capabilities the implementation advertises.
  - **Counts.** In `tools/conformance/harness/core/evidence.ts`, `applicableChecks` counts all check results: passed, failed, and explicitly unsupported. `unsupportedChecks` defaults to zero. The evaluated count is `applicableChecks - unsupportedChecks`. `nonApplicableChecks` counts `nonApplicableCheckIds`. `totalChecks` adds non-applicable and outside-profile checks to the applicable count; neither group is evaluated.
  - **Raw status.** `failedChecks > 0` means `fail`. With no failures, at least one evaluated check means `pass`: `passedChecks` equals the evaluated count. With zero evaluated checks, the status is `unsupported` if at least one check is explicitly unsupported or non-applicable, and `not_applicable` if neither count is positive.
  - **Selection.** If the only requested check requires two capabilities and the implementation advertises just one of them, the missing capability makes the check non-applicable. When no claimed certification profile requires that check, no checks are evaluated and the raw status is `unsupported`. When a claimed profile does require it, the harness records the missing required check as a failed verification result, so the raw status is `fail`.
  - **Presentation.** One pass and one unsupported result give two applicable checks, one evaluated check, and raw `pass`. This can display as `full_pass` or `capability_subset_pass` depending on capability coverage (`tools/scripts/lib/conformance-contract.test.ts`).
  - **Certificate.** In `tools/conformance/harness/core/certificate.ts`, the required set includes every plan check whose own claims or step claims intersect the profile’s claims. The set must be nonempty and every required check must have a `pass` result. A missing or unsupported required check blocks certification even on raw `pass`. Required evidence and fault-point activations are also checked.

