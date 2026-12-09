import { fromCompact, parseNotation } from '../src/notation.js';
const show = (s) => console.log(JSON.stringify(fromCompact(parseNotation(s))));
show(
  `(pools (ci (classes (light (cpuMillis 500) (memoryMiB 1536) (max auto)) (heavy (cpuMillis 1000))) (packing mostAllocated) (labels self-hosted ci-light ci)))`
);
show(
  `(admission (mode pooled) (ram (61.8% enqueue) (source cgroup system-ci.slice)) (weights (default 1) (label heavy 2) (label gpu 4)))`
);
show(
  `(version 1)\n(cluster (kind k3s) (server node-1) (agents node-2 node-3 node-4))`
);
show(`(weights (default 1) (label heavy 2))`);
show(
  `(version 1)\n(pool ci (classes (light (cpuMillis 500) (min 1) (max auto) (priority 100)) (heavy (cpuMillis 1000) (min 0))) (packing mostAllocated))\n(pool deploy (kind persistent) (count 4) (version 2.330.0) (restart idleOnly) (slice system-ci-runners.slice))`
);
show(
  `(hostBudget (slice system-ci.slice) (memoryHigh 7G) (memoryMax 8G) (cpuQuota 600%) (cpuWeight 20) (ioWeight 20) (swapMax 0) (runnerSlice (perRunnerMiB 256)))`
);
show(
  `(admission (mode pooled) (ram (61.8% enqueue) (source cgroup system-ci.slice)) (cpu (61.8% enqueue) (source load5)) (disk (61.8% enqueue) (path /var/lib/docker)) (githubApi (75% dequeue-one-at-a-time)) (minStartInterval 60s) (weights (default 1) (label heavy 2)))`
);
