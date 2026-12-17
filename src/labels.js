import { integer, requireValue } from './validation.js';

/** Labels GitHub adds to every self-hosted runner. */
export const implicitLabels = Object.freeze([
  'self-hosted',
  'linux',
  'windows',
  'macos',
  'x64',
  'arm64',
  'arm',
]);

const labelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const fold = (label) => label.toLowerCase();

/** Accept a single label or a list and return a de-duplicated list. */
export function labelList(
  value,
  name = 'runner labels',
  { caseSensitive = false } = {}
) {
  const normalize = caseSensitive ? (label) => label : fold;
  const list = value === undefined ? [] : [value].flat();
  requireValue(list.length <= 100, `At most 100 ${name}`);
  const result = [];
  for (const label of list) {
    requireValue(
      typeof label === 'string' && labelPattern.test(label),
      `Invalid ${name}: ${label}`
    );
    if (!result.some((item) => normalize(item) === normalize(label))) {
      result.push(label);
    }
  }
  return result;
}

/** Labels that route jobs to one pool, without the implicit GitHub labels. */
export function customLabels(labels) {
  return labels.filter((label) => !implicitLabels.includes(fold(label)));
}

/**
 * Normalise the labels, host label and priority of a pool or class.
 * `primary` is the label every runner of the pool carries (the scale set name
 * in fleet mode, the dedicated label in local mode).
 */
export function labelSettings(input, primary, { inherited } = {}) {
  const options = { caseSensitive: input.platform === 'gitlab' };
  const labels = labelList(
    [
      primary,
      ...labelList(input.labels ?? inherited?.labels, 'runner labels', options),
    ],
    'runner labels',
    options
  );
  requireValue(
    options.caseSensitive || customLabels(labels).length > 0,
    'A pool needs at least one custom label besides the GitHub defaults'
  );
  requireValue(
    input.hostLabel === undefined || typeof input.hostLabel === 'boolean',
    'hostLabel must be true or false'
  );
  requireValue(
    !options.caseSensitive ||
      labels.length +
        Number((input.hostLabel ?? inherited?.hostLabel) === true) <=
        50,
    'GitLab runners accept at most 50 tags including a host label'
  );
  const priority = input.priority ?? inherited?.priority;
  return {
    labels,
    hostLabel: input.hostLabel ?? inherited?.hostLabel ?? false,
    ...(priority === undefined
      ? {}
      : { priority: integer(priority, 0, 1000000000, 'pool priority') }),
  };
}

/**
 * GitHub and GitLab hand a job to a runner when the job's labels are a subset
 * of the runner's labels (case-insensitive on GitHub). A job must also name at
 * least one custom label, so `[self-hosted]` alone never reaches a pool.
 */
export function matchesLabels(
  jobLabels,
  poolLabels,
  { implicit = true, caseSensitive = false } = {}
) {
  const normalize = caseSensitive ? (label) => label : fold;
  if (!Array.isArray(jobLabels) || jobLabels.length === 0) {
    return false;
  }
  const offered = new Set(poolLabels.map(normalize));
  if (implicit) {
    for (const label of implicitLabels) {
      offered.add(label);
    }
  }
  const custom = new Set(
    (caseSensitive ? poolLabels : customLabels(poolLabels)).map(normalize)
  );
  return (
    jobLabels.every(
      (label) => typeof label === 'string' && offered.has(normalize(label))
    ) && jobLabels.some((label) => custom.has(normalize(label)))
  );
}

/** True when both lists hold the same labels, ignoring order and case. */
export function sameLabels(left, right, { caseSensitive = false } = {}) {
  const normalize = caseSensitive ? (label) => label : fold;
  const folded = (list) => [...new Set(list.map(normalize))].sort().join('\n');
  return (
    Array.isArray(left) &&
    left.every((label) => typeof label === 'string') &&
    left.length === new Set(left.map(normalize)).size &&
    folded(left) === folded(right)
  );
}

/**
 * Reject pools whose custom labels overlap in the same routing scope unless
 * both declare distinct priorities. Entries are `{name, route, labels, priority}`.
 * Returns the entries ordered by descending priority for routing.
 */
export function checkLabelOverlap(entries) {
  for (const [index, left] of entries.entries()) {
    for (const right of entries.slice(index + 1)) {
      if (left.route !== right.route) {
        continue;
      }
      const normalize = left.caseSensitive ? (label) => label : fold;
      const comparable = (labels) =>
        left.caseSensitive ? labels : customLabels(labels);
      const shared = comparable(left.labels).filter((label) =>
        comparable(right.labels).some(
          (other) => normalize(other) === normalize(label)
        )
      );
      requireValue(
        shared.length === 0 ||
          (left.priority !== undefined &&
            right.priority !== undefined &&
            left.priority !== right.priority),
        `Pools ${left.name} and ${right.name} share runner labels (${shared.join(', ')}) in ${left.route}; set distinct pool priorities or use separate labels`
      );
    }
  }
  return [...entries].sort(
    (left, right) => (right.priority ?? 0) - (left.priority ?? 0)
  );
}
