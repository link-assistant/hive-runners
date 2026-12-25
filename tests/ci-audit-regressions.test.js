import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'test-anywhere';
import { itUnless, noPosixShell, sandboxed } from './helpers/skip.js';

// Windows checkouts may convert tracked text to CRLF.
const readText = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

const roots = [
  '.',
  'examples/universal-app',
  '.github/actions/artifact-transport',
];

// Exclusive upper bounds from the advisories that broke all three audit jobs.
const vulnerableRanges = {
  '@actions/glob': ['0.5.0', '0.7.1'],
  'cross-spawn': ['7.0.0', '7.1.0'],
  minimatch: ['7.4.0', '11.0.8'],
  glob: ['13.0.5', '14.0.6'],
  tar: ['0.0.0', '8.0.2'],
};
const compareVersion = (left, right) => {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
};
function assertPatched(name, version, path) {
  const range = vulnerableRanges[name];
  if (range) {
    assert.ok(
      compareVersion(version, range[0]) < 0 ||
        compareVersion(version, range[1]) >= 0,
      `${path}: ${name}@${version} carries a known CI audit advisory`
    );
  }
}

describe('Patched dependency locks', () => {
  for (const root of roots) {
    it(`excludes the vulnerable archive, glob and spawn versions in ${root}`, () => {
      const { packages } = JSON.parse(
        readFileSync(`${root}/package-lock.json`, 'utf8')
      );
      for (const [path, dependency] of Object.entries(packages)) {
        if (dependency.version) {
          assertPatched(
            dependency.name || path.split('node_modules/').at(-1),
            dependency.version,
            `${root}/${path}`
          );
        }
      }
    });
  }

  it('also patches the independent Deno dependency graph', () => {
    const { npm } = JSON.parse(readFileSync('deno.lock', 'utf8'));
    for (const key of Object.keys(npm)) {
      const separator = key.lastIndexOf('@');
      assertPatched(
        key.slice(0, separator),
        key.slice(separator + 1),
        'deno.lock'
      );
    }
  });
});

describe('CI audit regressions', () => {
  for (const root of roots) {
    it(`records a decision for every dependency install script in ${root}`, () => {
      const manifest = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
      const lock = JSON.parse(
        readFileSync(`${root}/package-lock.json`, 'utf8')
      );
      for (const [path, dependency] of Object.entries(lock.packages)) {
        if (!dependency.hasInstallScript) {
          continue;
        }
        const name = path.split('node_modules/').at(-1);
        const policy = manifest.allowScripts || {};
        assert.ok(
          policy[name] === false ||
            policy[`${name}@${dependency.version}`] === true,
          `${root}: review and pin ${name}@${dependency.version}`
        );
      }
    });
  }

  it('records Deno decisions separately from npm install-script decisions', () => {
    const { allowScripts } = JSON.parse(readFileSync('deno.json', 'utf8'));
    const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    const npmPolicy = JSON.parse(
      readFileSync('package.json', 'utf8')
    ).allowScripts;
    for (const [path, dependency] of Object.entries(packages)) {
      if (!dependency.hasInstallScript) {
        continue;
      }
      const name = path.split('node_modules/').at(-1);
      const decision = npmPolicy[name] === false ? 'deny' : 'allow';
      assert.ok(
        allowScripts?.[decision]?.includes(`npm:${name}@${dependency.version}`),
        `Deno must independently ${decision} ${name}@${dependency.version}`
      );
    }
  });

  it('includes shipped applications in CodeQL analysis', () => {
    const config = readText('.github/codeql/codeql-config.yml');
    assert.doesNotMatch(config, /^\s*-\s*examples\s*$/m);
    assert.doesNotMatch(config, /^\s*-\s*examples\//m);
  });

  it('keeps Pages deployment permissions and preconditions', () => {
    const workflow = readText('.github/workflows/example-app.yml');
    const job = workflow
      .split('\n  pages-deploy:')[1]
      .split('\n  desktop-package:')[0];
    assert.match(
      job,
      /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/
    );
    assert.match(job, /needs: \[web-build, pages-check\]/);
    assert.match(
      job,
      /permissions:\n(?:\s+#[^\n]*\n)*\s+contents: read\n\s+pages: write\n\s+id-token: write\n\s+environment:/
    );
    assert.match(job, /name: github-pages/);
    assert.match(
      job,
      /run: node --throw-deprecation scripts\/deploy-pages\.mjs/
    );
    assert.match(job, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
    assert.match(
      job,
      /ARTIFACT_ID: \$\{\{ needs\.web-build\.outputs\.pages-artifact-id \}\}/
    );
    assert.match(
      workflow,
      /pages-artifact-id: \$\{\{ steps\.pages-artifact\.outputs\.artifact-id \}\}/
    );
    assert.match(workflow, /id: pages-artifact\n/);
    assert.doesNotMatch(
      job,
      /--disable-warning|--no-warnings|NODE_NO_WARNINGS/
    );
  });

  it('installs artifact dependencies without deprecated packages', () => {
    const lock = JSON.parse(
      readFileSync(
        '.github/actions/artifact-transport/package-lock.json',
        'utf8'
      )
    );
    assert.deepEqual(
      Object.entries(lock.packages)
        .filter(([, entry]) => entry.deprecated)
        .map(([path]) => path),
      []
    );
  });

  for (const files of [
    { 'src/index.js': 'const broken = ;' },
    { 'scripts/nested/adapter.cjs': 'module.exports = ;' },
    { 'tests/nested/check.mjs': 'export const broken = ;' },
    {},
  ]) {
    itUnless(sandboxed || noPosixShell)(
      `syntax gate rejects incomplete evidence: ${Object.keys(files).join(', ') || 'empty repository'}`,
      () => {
        const root = mkdtempSync(join(tmpdir(), 'ci-syntax-'));
        try {
          assert.equal(
            spawnSync('git', ['init', '-q'], { cwd: root }).status,
            0
          );
          for (const [file, source] of Object.entries(files)) {
            mkdirSync(dirname(join(root, file)), { recursive: true });
            writeFileSync(join(root, file), source);
          }
          assert.equal(spawnSync('git', ['add', '.'], { cwd: root }).status, 0);
          const result = spawnSync(
            'bash',
            [resolve('scripts/check-mjs-syntax.sh')],
            { cwd: root, encoding: 'utf8' }
          );
          assert.notEqual(result.status, 0, result.stdout + result.stderr);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    );
  }

  itUnless(sandboxed || noPosixShell)(
    'syntax gate accepts valid nested shipped code',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'ci-syntax-valid-'));
      try {
        assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
        mkdirSync(join(root, 'examples/app/src'), { recursive: true });
        writeFileSync(
          join(root, 'examples/app/src/index.mjs'),
          'export const ready = true;'
        );
        assert.equal(spawnSync('git', ['add', '.'], { cwd: root }).status, 0);
        const result = spawnSync(
          'bash',
          [resolve('scripts/check-mjs-syntax.sh')],
          { cwd: root, encoding: 'utf8' }
        );
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /1 file\(s\), 0 failure\(s\)/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});

itUnless(sandboxed, noPosixShell)(
  'audits every tracked npm lock before either release path and aggregates failures',
  () => {
    const paths = spawnSync('git', ['ls-files', '*package-lock.json'], {
      encoding: 'utf8',
    });
    assert.equal(paths.status, 0);
    assert.deepEqual(
      paths.stdout.trim().split('\n').map(dirname).sort(),
      [...roots].sort()
    );
    const release = readText('.github/workflows/release.yml');
    const audit = release
      .split(
        '      - name: Audit all release locks on the publishing revision'
      )[1]
      .split('\n      - name:')[0];
    assert.match(audit, /if: \$\{\{ !cancelled\(\) \}\}/);
    const command = audit.split('run: |\n')[1];
    const result = spawnSync(
      'bash',
      [
        '-c',
        `bash() { echo "$AUDIT_DIR"; test "$AUDIT_DIR" != "."; }\n${command}`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_WORKSPACE: process.cwd() },
      }
    );
    assert.equal(result.status, 1);
    assert.deepEqual(result.stdout.trim().split('\n'), roots);
  }
);
