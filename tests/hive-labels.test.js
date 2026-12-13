import { strict as assert } from 'node:assert';
import { describe, it } from 'test-anywhere';
import {
  checkLabelOverlap,
  labelSettings,
  matchesLabels,
  sameLabels,
} from '../src/labels.js';
import { assignDemand } from '../src/local/controller.js';
import { runnerLabels } from '../src/local/provider.js';
import { fromCompact, parseNotation, readData } from '../src/notation.js';
import { slicePath } from '../src/slices.js';

describe('runner label sets', () => {
  const pool = ['ci-light', 'ci'];

  it('admits a job whose labels are a subset of the pool labels', () => {
    assert.equal(matchesLabels(['self-hosted', 'ci'], pool), true);
    assert.equal(matchesLabels(['ci'], pool), true);
    assert.equal(matchesLabels(['ci', 'ci-light'], pool), true);
    assert.equal(matchesLabels(['CI', 'Linux', 'X64'], pool), true);
  });

  it('refuses jobs with foreign labels or only GitHub defaults', () => {
    assert.equal(matchesLabels(['ci', 'gpu'], pool), false);
    assert.equal(matchesLabels(['self-hosted'], pool), false);
    assert.equal(matchesLabels([], pool), false);
    assert.equal(matchesLabels(undefined, pool), false);
    assert.equal(
      matchesLabels(['self-hosted', 'ci'], pool, { implicit: false }),
      false
    );
  });

  it('normalises labels, hostLabel and priority', () => {
    assert.deepEqual(
      labelSettings({ labels: ['self-hosted', 'ci', 'CI'] }, 'ci-light'),
      { labels: ['ci-light', 'self-hosted', 'ci'], hostLabel: false }
    );
    assert.deepEqual(
      labelSettings(
        { labels: 'ci', hostLabel: true, priority: 200 },
        'ci-heavy'
      ),
      { labels: ['ci-heavy', 'ci'], hostLabel: true, priority: 200 }
    );
    assert.throws(
      () => labelSettings({}, 'self-hosted'),
      /at least one custom label/
    );
    assert.throws(
      () => labelSettings({ labels: ['bad label'] }, 'ci'),
      /Invalid runner labels/
    );
    assert.throws(
      () => labelSettings({ hostLabel: 'yes' }, 'ci'),
      /hostLabel must be true or false/
    );
  });

  it('rejects overlapping pools unless both set distinct priorities', () => {
    const light = { name: 'light', route: 'r', labels: ['light', 'ci'] };
    const heavy = { name: 'heavy', route: 'r', labels: ['heavy', 'ci'] };
    assert.throws(
      () => checkLabelOverlap([light, heavy]),
      /Pools light and heavy share runner labels \(ci\)/
    );
    assert.throws(
      () =>
        checkLabelOverlap([
          { ...light, priority: 1 },
          { ...heavy, priority: 1 },
        ]),
      /set distinct pool priorities/
    );
    assert.deepEqual(
      checkLabelOverlap([
        { ...light, priority: 100 },
        { ...heavy, priority: 200 },
      ]).map(({ name }) => name),
      ['heavy', 'light']
    );
    assert.deepEqual(
      checkLabelOverlap([light, { ...heavy, route: 'other' }]).map(
        ({ name }) => name
      ),
      ['light', 'heavy']
    );
  });

  it('compares registered runner labels as sets', () => {
    assert.equal(sameLabels(['ci', 'Light'], ['light', 'ci']), true);
    assert.equal(sameLabels(['ci', 'ci'], ['ci']), false);
    assert.equal(sameLabels(['ci'], ['ci', 'light']), false);
  });

  it('adds the node name to runners of hostLabel pools', () => {
    assert.deepEqual(
      runnerLabels({ labels: ['ci'], hostLabel: true }, { node: 'node-2' }),
      ['ci', 'node-2']
    );
    assert.deepEqual(
      runnerLabels({ labels: ['ci'], hostLabel: false }, { node: 'node-2' }),
      ['ci']
    );
  });

  it('routes each job to the highest-priority matching pool once', () => {
    const config = {
      routing: ['heavy', 'light'],
      pools: {
        light: { platform: 'github', origin: 'https://github.com' },
        heavy: { platform: 'github', origin: 'https://github.com' },
      },
    };
    assert.deepEqual(
      assignDemand(config, {
        light: [
          { id: '1', labels: ['ci'] },
          { id: '2', labels: ['ci-light'] },
        ],
        heavy: [{ id: '1', labels: ['ci'] }],
      }),
      {
        heavy: [{ id: '1', labels: ['ci'] }],
        light: [{ id: '2', labels: ['ci-light'] }],
      }
    );
    assert.deepEqual(assignDemand({ pools: config.pools }, { light: ['7'] }), {
      light: [{ id: '7', labels: [] }],
    });
  });
});

describe('compact Links Notation', () => {
  it('decodes named sections, one-field records and repeated keys', () => {
    const value = fromCompact(
      parseNotation(`(pool ci
  (classes
    (light (cpuMillis 500) (memoryMiB 1536) (min 1) (max auto) (priority 100))
    (heavy (cpuMillis 1000))))
(pool deploy (kind persistent) (count 4))
(labels self-hosted ci-light ci)`)
    );
    assert.deepEqual(value, {
      pool: {
        ci: {
          classes: {
            light: {
              cpuMillis: 500,
              memoryMiB: 1536,
              min: 1,
              max: 'auto',
              priority: 100,
            },
            heavy: { cpuMillis: 1000 },
          },
        },
        deploy: { kind: 'persistent', count: 4 },
      },
      labels: ['self-hosted', 'ci-light', 'ci'],
    });
  });

  it('keeps JSON documents unchanged', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'hive-notation-'));
    try {
      await writeFile(join(directory, 'a.json'), '{"labels":["ci"]}');
      assert.deepEqual(await readData(join(directory, 'a.json')), {
        labels: ['ci'],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('systemd slices', () => {
  it('maps nested slice names to cgroup paths', () => {
    assert.equal(slicePath('system-ci.slice'), 'system.slice/system-ci.slice');
    assert.equal(
      slicePath('system-ci-runners.slice'),
      'system.slice/system-ci.slice/system-ci-runners.slice'
    );
    assert.throws(() => slicePath('../etc.slice'), /Invalid systemd slice/);
  });
});
