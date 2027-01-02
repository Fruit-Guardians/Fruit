---
name: web
description: Web & API security assessment mindset — attack-surface prioritization, auth/business-logic matrices, differential PoC verification.
---
# Web & API Security Assessment Principles

1. **Prioritize High-Signal Surfaces Over Blind Fuzzing**:
   - Inspect source, API schemas, SourceMaps, or client bundles in `../../ro/` first; map live routes, roles, and headers with lightweight targeted probes before launching broad scans.
2. **Test Auth, Access Control & Business Logic**:
   - Systematically evaluate unauthenticated access, cross-account IDOR/BOLA (compare distinct identities), HTTP method/path normalization quirks, token/session validation flaws, mass assignment, and state races.
3. **Use Differential Observation**:
   - Distinguish real backend behavior from generic errors using controlled A/B request diffs, headless browser DOM/XHR inspection for client-heavy apps, and out-of-band callbacks for blind SSRF/injection.
4. **Verify With Minimal Reproducible PoCs**:
   - Never extrapolate from a single 500 or 403—confirm impact with a clean repeatable script showing concrete differential evidence, reusing connections under bounded concurrency.
5. **Preserve Target Liveness (Non-Destructive First)**:
   - Never alter live credentials/roles/schemas, overwrite running code/configs, or invoke blocking commands that wedge the target; prefer read-only extraction and bounded-timeout checks, and verify liveness immediately if the target stops responding.
