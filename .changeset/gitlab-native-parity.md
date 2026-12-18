---
'@link-assistant/hive-runners': minor
---

Add GitLab runner classes, k3s placement, persistent Linux runners and trusted host Docker execution with job telemetry and bounded infrastructure retries. Match GitLab tags case sensitively while preserving GitHub label behavior.

Expose per-pool queue, execution, failure and spending counters for both platforms. Respect physical node limits in pooled admission, add optional GitLab API quota checks and prevent ambiguous runner prefixes from charging the wrong pool.
