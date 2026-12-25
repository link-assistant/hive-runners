import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL, URL } from 'node:url';

const audit = 'dev/log/issues/22/pulls/23';
const read = (file) => readFileSync(file, 'utf8');

// Independent of Markdown order and status. Losing a row must fail closed.
const required = `
1.fleet 1.capacity 1.scopes 1.market 1.operations 1.research
2.data 2.review 3.audit 4.ci 4.release 5.budgets 5.pressure 5.tree 5.nested
6.lifecycle 6.nodes 7.scope 8.recovery 9.bootstrap 10.dependencies
11.classes 11.priority 12.queue 13.labels 14.service 15.slice 16.trust
17.cluster 18.cleanup 18.retry 20.scope 21.integration
22.gitlab 22.github 22.study 23.expansion 23.gate
`
  .trim()
  .split(/\s+/);

// Only these items require hosts, permissions or publication outside PR CI.
const external = new Set(
  `
2.private 3.pages 3.graph 6.native 6.matrix 9.publisher 12.host
14.playbook 16.job 17.rebuild 19.publish 19.private 22.live 23.comparison
`
    .trim()
    .split(/\s+/)
);

function verifyReport(key, load) {
  const path = `${audit}/evidence/${key}.json`;
  const report = JSON.parse(load(path));
  if (
    report.key !== key ||
    !/^[0-9a-f]{40}$/.test(report.revision) ||
    new URL(report.run).protocol !== 'https:' ||
    report.result !== 'success' ||
    typeof report.observed !== 'string' ||
    !report.observed.trim()
  ) {
    throw new Error(`Invalid external verification in ${path}`);
  }
}

function evidenceFile(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0;
}

function requirement(line, remaining, exists) {
  const cells = line
    .trim()
    .split('|')
    .map((value) => value.trim());
  const [, key, state, description, path] = cells;
  if (
    cells.length !== 6 ||
    cells[5] ||
    !description ||
    !remaining.delete(key)
  ) {
    throw new Error(`Unexpected, duplicate or malformed requirement ${key}`);
  }
  if (
    !/^[\w.-]+(?:\/[\w.-]+)+$/.test(path) ||
    path.split('/').includes('..') ||
    !exists(path)
  ) {
    throw new Error(`Missing evidence for ${key} at ${path}`);
  }
  return { key, state, description };
}

export function checkDelivery(
  markdown,
  { exists = evidenceFile, load = read } = {}
) {
  const remaining = new Set([...required, ...external]);
  const pending = [];
  for (const line of markdown.split('\n')) {
    if (
      !line.startsWith('|') ||
      line.startsWith('| Key |') ||
      line.startsWith('| ---')
    ) {
      continue;
    }
    const { key, state, description } = requirement(line, remaining, exists);
    if (state === 'external' && external.has(key)) {
      pending.push({ key, description });
    } else if (state !== 'checked') {
      throw new Error(`Unfinished requirement ${key} (${state})`);
    } else if (external.has(key)) {
      verifyReport(key, load);
    }
  }
  if (remaining.size) {
    throw new Error(`Missing requirements ${[...remaining].join(', ')}`);
  }
  return pending;
}

// The release itself produces the tag and the token-free publication proof.
// Pipeline Status still requires both, even on a publication run.
export function blockers(pending, event, preflight) {
  if (event === 'pull_request') {
    return [];
  }
  return preflight
    ? pending.filter(({ key }) => !['9.publisher', '19.publish'].includes(key))
    : pending;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const pending = checkDelivery(read(`${audit}/delivery.md`));
  for (const { key, description } of pending) {
    console.log(`Outstanding — ${key} — ${description}`);
  }
  const required = blockers(
    pending,
    process.env.GITHUB_EVENT_NAME,
    process.argv[2] === '--preflight'
  );
  if (required.length) {
    console.error(
      `::error title=Outstanding delivery checks::${required.map(({ key }) => key).join(', ')}. See ${audit}/delivery.md for the required evidence.`
    );
    console.error(
      `Delivery incomplete. Complete the listed checks and record each successful run as described in ${audit}/delivery.md.`
    );
    process.exitCode = 1;
  }
}
