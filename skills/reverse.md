---
name: reverse
description: Reverse engineering & logic inversion mindset — format triage, forward-model verification, algebraic/SMT recovery.
---
# Reverse Engineering Principles

1. **Classify Format & Peel Obfuscation First**:
   - Inspect inputs in `../../ro/` to determine true artifact format (native binary, bytecode, VM, firmware, packed/stripped executable); unpack or dump decrypted code/tables dynamically before analyzing core logic.
2. **Anchor on Observable I/O & Isolate Core Logic**:
   - Prefer high-level decompilation and trace from I/O, exports, or string/constant cross-references to separate essential transforms from boilerplate, anti-debug checks, or opaque predicates.
3. **Validate Forward Model Before Inverting**:
   - Re-implement the forward transform in a clean script and confirm exact agreement against real execution/debugger state on known inputs before attempting algebraic inversion or SMT solving.
4. **Confirm End-to-End Against the Real Artifact**:
   - Always test recovered inputs, keys, or behavioral conclusions back against the original binary or runtime before reporting.
