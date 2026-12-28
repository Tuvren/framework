---
"@tuvren/backend-testkit": patch
---

Backend certification now verifies that its recovery checks detect a stale completed step and a missing consumed staged result after a checkpoint commits but its acknowledgement is lost. Two negative controls for the `kernel.memory` profile prove that sensitivity; the checks themselves are unchanged.
