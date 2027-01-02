---
name: java-audit
description: JVM & enterprise Java security mindset — decompilation, framework/filter bypasses, expression/deserialization sinks.
---
# JVM & Enterprise Java Audit Principles

1. **Establish Stack & Exposure From Artifacts**:
   - Decompile `.jar`/`.war`/`.class` files from `../../ro/` into your writable workspace; map framework and dependency versions, security filter chains, configuration secrets, and exposed diagnostic or management endpoints first.
2. **Target Boundary Mismatches & High-Impact Sinks**:
   - Focus on path/routing normalization discrepancies between auth filters and controllers, expression/template evaluation, unsafe deserialization or polymorphic JSON/YAML binding, lookup/JNDI sinks, and dynamic classloading.
3. **Confirm Preconditions Before Crafting Chains**:
   - Verify exact dependency versions, classpath gadgets, and JVM constraints empirically before building complex exploit chains; confirm impact with a minimal isolated PoC.
