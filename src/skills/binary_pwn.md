---
name: binary-pwn
description: Memory-safety & binary exploitation mindset — triage, dynamic state verification, local-before-remote PoC.
---
# Binary Exploitation & Memory-Safety Principles

1. **Triage Protections & Logic Before Exploiting**:
   - Inspect binaries and linked libraries in `../../ro/` to determine architecture, mitigations (NX, PIE, canary, RELRO, seccomp), and input surfaces; prefer decompiled pseudocode over raw assembly to locate memory-safety bugs (overflow, OOB, UAF, format string, integer flaws).
2. **Measure Runtime State Empirically**:
   - Never guess stack/heap offsets or register states—use an interactive debugger in a persistent `pty` session to verify exact crash conditions, memory layouts, and leak primitives.
3. **Verify Locally Before Targeting Remote**:
   - Build a clean, deterministic PoC in your writable workspace and confirm reliable impact against the local binary first, then adapt to remote transport, buffering, and library differences.
