---
"@tuvren/backend-testkit": patch
---

The fault-seam import guard in this package’s test suite now ignores matches in files named exactly `CHANGELOG.md`, and no longer exempts other lines that merely contain that file name. No runtime surface changed.
