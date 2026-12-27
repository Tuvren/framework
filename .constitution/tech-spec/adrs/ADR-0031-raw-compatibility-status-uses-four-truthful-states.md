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
- **Decision:** Raw compatibility status is exactly `pass`, `fail`, `unsupported`, or `not_applicable`. `pass` requires `applicableChecks > 0`, `failedChecks === 0`, and `passedChecks === applicableChecks`. For results containing explicitly unsupported checks, **Observed (2026-12-27)** below supersedes this formula. `fail` means `failedChecks > 0`. `unsupported` means the suite is relevant to the implementation boundary but the implementation advertises no capabilities required by the suite. `not_applicable` means the suite does not target the implementation boundary, surface, or authority packet. `status: "pass"` with `applicableChecks === 0` is invalid.
- **Consequences:** Compatibility reporting must preserve the difference between "nothing to run because this implementation does not support the suite" and "the suite does not apply here." `reportStatus` may remain a presentation/classification field, but it must not contradict raw `status`.
- **Observed (2026-12-27):** Explicitly unsupported checks change the pass denominator in the decision above.
  - **Counts.** In `tools/conformance/harness/core/evidence.ts`, `applicableChecks` counts all check results: passed, failed, and explicitly unsupported. `unsupportedChecks` defaults to zero. The evaluated count is `applicableChecks - unsupportedChecks`. `nonApplicableChecks` counts `nonApplicableCheckIds`. `totalChecks` adds non-applicable and outside-profile checks to the applicable count; neither group is evaluated.
  - **Raw status.** Any failure means `fail`. Otherwise, `pass` requires at least one evaluated check and all evaluated checks to pass. With none evaluated, the status is `unsupported` if any check is explicitly unsupported or non-applicable, and `not_applicable` otherwise.
  - **Presentation.** One pass and one unsupported result give two applicable checks, one evaluated check, and raw `pass`. This can display as `full_pass` or `capability_subset_pass` depending on capability coverage (`tools/scripts/lib/conformance-contract.test.ts`).
  - **Certificate.** In `tools/conformance/harness/core/certificate.ts`, the required set includes every plan check whose own claims or step claims intersect the profile’s claims. The set must be nonempty and every required check must have a `pass` result. A missing or unsupported required check blocks certification even on raw `pass`. Required evidence and fault-point activations are also checked.

