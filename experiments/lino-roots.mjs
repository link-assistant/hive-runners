import { parseNotation } from '../src/notation.js';
for (const s of [
  `(version 1)\n(prefix hive)\n(pools (ci (scope "org/repo") (capacity 2)))`,
  `((version 1) (pools (ci (scope org/repo))))`,
  `(cluster (kind k3s) (server node-1) (agents node-2 node-3 node-4) (scheduler mostAllocated))`,
  `(weights (default 1) (label heavy 2))`,
  `(hostBudget (slice system-ci.slice) (memoryHigh 7G) (cpuQuota 600%) (runnerSlice (perRunnerMiB 256)))`,
  `(x (flag true) (n 1.5) (s "a b"))`,
]) {
  try {
    console.log(JSON.stringify(parseNotation(s)));
  } catch (e) {
    console.log('ERR', e.message);
  }
}
