---
name: crypto-protocol
description: Applied cryptography & custom protocol analysis — oracle modeling, state/key recovery, algebraic & timing flaws.
---
# Cryptography & Custom Protocol Principles

1. **Model the Primitive & Observable Oracle First**:
   - Identify the exact algorithm, mode, padding, randomness source, and every signal the target leaks (error distinctions, timing, lengths, partial outputs, state persistence) before attempting attacks.
2. **Check Structural Flaws Before Brute Force**:
   - Prioritize algebraic and implementation weaknesses: nonce/IV reuse, predictable or time-seeded PRNGs, unauthenticated ciphertext malleability, padding/decryption oracles, weak asymmetric parameters, hash length-extension, and replay/downgrade flaws.
3. **Validate Your Forward Model Empirically**:
   - Re-implement the target's transform locally and confirm exact agreement on known inputs before running inversion, lattice, or SMT solvers.
4. **Probe Protocol State Machines**:
   - Test buffering, pipelining, out-of-order frames, partial writes, and session-binding assumptions—protocol logic errors frequently bypass strong primitives outright.
