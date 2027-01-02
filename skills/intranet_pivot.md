---
name: intranet-pivot
description: Post-access reconnaissance & lateral movement mindset — credential/key reuse, topology mapping, persistent tunnels.
---
# Internal Network & Lateral Movement Principles

1. **Harvest Local Context After Every Foothold**:
   - Gather current identity, network topology (interfaces, routes, listening services, hosts/DNS), service configs, SSH keys, tokens, and application or database credentials before pivoting further.
2. **Maintain & Reuse Persistent Tunnels**:
   - Check existing shared PTY sessions and known pivot topology before opening duplicate channels; keep long-lived shells and local SOCKS/port-forward listeners in `pty(scope='shared')` on unprivileged loopback ports.
3. **Expand Deliberately Across Trust Zones**:
   - Correlate discovered credentials, keys, and internal service bindings against reachable internal hosts; verify privilege boundaries methodically instead of running noisy blind scans.
4. **Respect Scope & Infrastructure Boundaries**:
   - Never probe out-of-scope hosts, bridge gateways, or host management planes; discover internal targets strictly from target-side vantage points.
