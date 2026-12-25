// Use raw NUL-delimited records so both sides of moves, mode changes and
// placeholder edits are checked, including paths that contain newlines.
import { execFileSync } from 'node:child_process';

const marker =
  /^# \.gitkeep file auto-generated at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z for PR creation at branch [\w./-]+ for issue https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+\n?$/;
const session =
  /^dev\/log\/issues\/\d+\/pulls\/\d+\/sessions\/[\w.-]+\/(?:metadata\.json|solve\.log|[\w.-]+\.jsonl)$/;

export function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function inert(cwd, path, modes, blobs) {
  const placeholder = path === '.gitkeep' || path.endsWith('/.gitkeep');
  if (!placeholder && !session.test(path)) {
    return false;
  }
  return modes.every((mode, index) => {
    if (mode === '000000') {
      return true;
    }
    if (mode !== '100644') {
      return false;
    }
    if (!placeholder) {
      return true;
    }
    const blob = blobs[index];
    if (Number(git(cwd, 'cat-file', '-s', blob)) > 1024) {
      return false;
    }
    const content = git(cwd, 'cat-file', 'blob', blob);
    return content === '' || marker.test(content);
  });
}

export function changes(cwd, from, to) {
  const raw = git(
    cwd,
    'diff',
    '--no-renames',
    '--raw',
    '--no-abbrev',
    '-z',
    from,
    to,
    '--'
  );
  const fields = raw.split('\0');
  const inputs = [];
  const paths = [];
  for (let i = 0; i < fields.length - 1; i += 2) {
    const header = fields[i];
    const path = fields[i + 1];
    const match =
      /^:(\d{6}) (\d{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) [ADMT]$/.exec(header);
    if (!match || !path || path.includes('\uFFFD')) {
      throw new Error('Unknown Git record');
    }
    paths.push(path);
    if (!inert(cwd, path, match.slice(1, 3), match.slice(3))) {
      inputs.push([header, path]);
    }
  }
  return { empty: !raw, inputs, paths };
}
