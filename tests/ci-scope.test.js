import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'test-anywhere';
import { parse } from 'yaml';
import { planCi } from '../scripts/plan-ci.mjs';
import { itUnless, sandboxed } from './helpers/skip.js';

const session = 'dev/log/issues/24/pulls/25/sessions/session-1';
const marker =
  '# .gitkeep file auto-generated at 2026-12-25T18:13:45.245Z for PR creation at branch issue-24-15beab92b729 for issue https://github.com/link-assistant/hive-runners/issues/24';

itUnless(sandboxed)(
  'plans placeholder creation, session logging and cleanup against tested merge inputs',
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ci-scope-'));
    const git = (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const write = (path, content) => writeFileSync(join(cwd, path), content);
    const commit = () => {
      git('add', '-f', '.');
      git('commit', '-qm', 'update');
      return git('rev-parse', 'HEAD');
    };
    try {
      git('init', '-qb', 'main');
      git('config', 'user.name', 'CI');
      git('config', 'user.email', 'ci@example.org');
      write('src.js', 'base');
      const base = commit();
      git('checkout', '-qb', 'feature');
      const runs = [];
      const gates = new Map();
      const workflow = 'release.yml';
      const api = async (method, path) => {
        assert.equal(method, 'GET');
        if (path.includes('/workflows/release.yml/runs?'))
          return { workflow_runs: runs };
        const id = Number(path.match(/runs\/(\d+)\/jobs/)[1]);
        return { jobs: [{ name: 'Pipeline Status', ...gates.get(id) }] };
      };
      function record(tip, key) {
        const id = runs.length + 1;
        runs.unshift({
          id,
          event: 'pull_request',
          head_sha: tip,
          path: '.github/workflows/release.yml',
          conclusion: 'success',
        });
        gates.set(id, {
          conclusion: key ? 'success' : 'skipped',
          steps: [
            { name: `Setup Node.js for inputs ${key}`, conclusion: 'success' },
          ],
        });
      }
      async function plan(
        before,
        tip,
        action = 'synchronize',
        target = base,
        request = api,
        draft = false
      ) {
        const merge = git(
          'commit-tree',
          git('rev-parse', `${tip}^{tree}`),
          '-p',
          target,
          '-p',
          tip,
          '-m',
          'Merge'
        );
        git('checkout', '-q', '--detach', merge);
        const result = await planCi({
          cwd,
          workflow,
          name: 'pull_request',
          api: request,
          event: {
            action,
            before,
            after: tip,
            number: 25,
            pull_request: {
              draft,
              base: { sha: target },
              head: { sha: tip, ref: 'feature' },
            },
          },
        });
        git('checkout', '-q', 'feature');
        return result;
      }
      write('.gitkeep', marker);
      const initial = commit();
      assert.equal((await plan(undefined, initial, 'opened')).skip, true);
      write('src.js', 'feature');
      const code = commit();
      const tested = await plan(initial, code);
      assert.equal(tested.skip, false);
      assert.match(tested.key, /^[a-f0-9]{64}$/);
      record(code, tested.key);
      mkdirSync(join(cwd, session), { recursive: true });
      for (const file of ['solve.log', 'metadata.json', 'codex-abc.jsonl'])
        write(`${session}/${file}`, 'record');
      const log = commit();
      assert.equal((await plan(code, log)).skip, true);
      assert.equal((await plan(initial, log)).skip, false);
      assert.equal((await plan(code, log, 'ready_for_review')).skip, false);
      assert.equal(
        (await plan(code, log, 'synchronize', base, api, true)).skip,
        false
      );
      assert.equal(
        (
          await plan(code, log, 'synchronize', base, async () => {
            throw new Error('unavailable');
          })
        ).skip,
        false
      );
      assert.equal((await plan('0'.repeat(40), log)).skip, false);
      const advanced = git(
        'commit-tree',
        git('rev-parse', `${base}^{tree}`),
        '-p',
        base,
        '-m',
        'New base'
      );
      assert.equal(
        (await plan(code, log, 'synchronize', advanced)).skip,
        false
      );
      runs[0].conclusion = 'failure';
      assert.equal((await plan(code, log)).skip, false);
      runs[0].conclusion = 'success';
      record(log);
      git('rm', '-q', '.gitkeep');
      const cleanup = commit();
      assert.equal((await plan(log, cleanup)).skip, true);
      const push = (before) =>
        planCi({
          cwd,
          name: 'push',
          event: { before, after: git('rev-parse', 'HEAD') },
        });
      assert.equal((await push(code)).skip, true);
      assert.equal((await push(initial)).skip, false);
      write('.gitkeep', 'payload');
      const filled = commit();
      assert.equal((await push(cleanup)).skip, false);
      write('.gitkeep', '');
      const empty = commit();
      assert.equal((await push(filled)).skip, false);
      git('update-index', '--chmod=+x', '.gitkeep');
      git('commit', '-qm', 'executable');
      assert.equal((await push(empty)).skip, false);
      git('mv', 'src.js', `${session}/code.jsonl`);
      commit();
      assert.equal((await push(git('rev-parse', 'HEAD^'))).skip, false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
);

it('routes every PR workflow before suites and leaves unexpected planner failures visible', () => {
  const directory = '.github/workflows';
  let count = 0;
  for (const file of readdirSync(directory)) {
    const { on, jobs } = parse(readFileSync(join(directory, file), 'utf8'));
    if (!on.pull_request) continue;
    count++;
    const release = file === 'release.yml';
    const scope = release ? 'detect-changes' : 'scope';
    const planner = jobs[scope];
    if (release) {
      assert.ok(
        planner.steps.some((s) => s.run === 'node scripts/plan-ci.mjs')
      );
      assert.match(
        planner.steps.find((s) => s.id === 'changes').if,
        /steps.plan.outputs.skip != 'true'/
      );
      assert.match(jobs['version-check'].if, /outputs.skip != 'true'/);
      assert.match(jobs['release-preflight'].if, /outputs.skip != 'true'/);
    } else {
      assert.equal(planner.uses, './.github/workflows/ci-scope.yml');
      assert.equal(planner.with.workflow, file);
      for (const [name, job] of Object.entries(jobs)) {
        if (name === scope || name === 'pipeline-status') continue;
        assert.ok(job.needs?.length, `${file} ${name}`);
        if (job.needs.includes(scope))
          assert.match(job.if, /needs.scope.outputs.skip != 'true'/);
      }
    }
    const gate = jobs['pipeline-status'];
    assert.ok(gate.needs.includes(scope));
    assert.match(
      gate.if,
      /!cancelled\(\).*result != 'success'.*outputs.skip != 'true'/
    );
    assert.ok(
      gate.steps.some(
        (s) =>
          s.name ===
          `Setup Node.js for inputs \${{ needs.${scope}.outputs.key }}`
      )
    );
  }
  assert.equal(count, 7);
});
