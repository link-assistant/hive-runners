import { parseNotation, formatNotation } from '../src/notation.js';
const samples = [
  `(pools (ci (classes (light (cpuMillis 500) (memoryMiB 1536) (max auto)) (heavy (cpuMillis 1000))) (packing mostAllocated) (labels (self-hosted ci-light ci))))`,
  `(
  pools (
    ci (
      classes (
        light ( cpuMillis 500 memoryMiB 1536 max "auto" )
      )
      labels ( "self-hosted" "ci-light" )
      hostLabel true
    )
  )
)`,
  `(admission (mode pooled) (ram (61.8% enqueue)))`,
];
for (const s of samples) {
  try {
    console.log(JSON.stringify(parseNotation(s)));
  } catch (e) {
    console.log('ERR', e.message);
  }
}
console.log(
  formatNotation({
    pools: {
      ci: {
        classes: { light: { cpuMillis: 500, max: 'auto' } },
        labels: ['a', 'b'],
        hostLabel: true,
      },
    },
  })
);
