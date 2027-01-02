---
name: code-audit
description: White-box source code audit mindset — trust boundaries, entry-to-sink tracing, auth/state/concurrency flaws.
---
# Source Code Security Audit Principles

1. **Map Trust Boundaries Before Deep-Reading**:
   - Start from `../../ro/` entry points (HTTP/RPC handlers, parsers, CLI, webhooks), authn/authz middleware, and privileged operations; prioritize code paths crossing trust zones over boilerplate.
2. **Trace Inputs & Check Enforced Invariants**:
   - Follow untrusted data from entry to sensitive sinks (command, SQL, template, filesystem path, SSRF, deserialization, memory ops); compare what code *assumes* against what it actually *enforces* (default-allow branches, missing ownership checks, normalization gaps).
3. **Audit State Transitions & Concurrency**:
   - Inspect multi-step workflows, idempotency, TOCTOU/race windows, mass assignment, and credential or cryptographic misuse across handlers and shared helpers.
4. **Prove Reachability & Impact**:
   - Never stop at a code smell—verify realistic reachability and attacker control with a minimal reproducible PoC or concrete execution trace in your workspace.
