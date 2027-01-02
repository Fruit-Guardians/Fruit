---
name: cloud-k8s
description: Cloud, container & Kubernetes security mindset — isolation boundaries, identity/RBAC paths, metadata & secrets.
---
# Cloud-Native & Container Security Principles

1. **Map Isolation & Runtime Boundaries First**:
   - Assess current privileges, Linux capabilities, namespace/cgroup isolation, mounted filesystems, exposed container runtime sockets, environment variables, and injected secret volumes.
2. **Trace Effective Identity & Transitive Permissions**:
   - Inspect workload identities, service-account tokens, and cloud IAM credentials; look beyond direct admin roles to transitive privilege paths (workload creation/exec, secret reads, role escalation, host mounts).
3. **Check Internal Control Planes & Metadata**:
   - Evaluate reachable internal management APIs, trust-policy misconfigurations, writable shared volumes, and SSRF paths into authorized metadata or control services.
4. **Honor Authorization Boundaries**:
   - Stay strictly within explicitly authorized namespaces, accounts, and environments; never probe underlying host infrastructure outside scope.
