import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'test-anywhere';
import { blockers, checkDelivery } from '../scripts/check-delivery.mjs';

const read = (path) => readFileSync(path, 'utf8');
const audit = 'dev/log/issues/22/pulls/23';
const ledger = read(`${audit}/delivery.md`);

describe('delivery inventory', () => {
  it('covers every historical issue and merged PR and runs in Pipeline Status', () => {
    const history = read(`${audit}/history.jsonl`)
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      history.map((entry) => entry.number),
      Array.from({ length: 21 }, (_, i) => i + 1)
    );
    for (const { number, title, body } of history) {
      assert.ok(title && body && ledger.includes(`| ${number}.`));
    }
    checkDelivery(ledger);
    assert.match(
      read('.github/workflows/release.yml'),
      /pipeline-status:[\s\S]+check-pipeline-status\.sh[\s\S]+node scripts\/check-delivery\.mjs/
    );
  });
  it('rejects gaps, duplicates, broken evidence and unsupported exemptions', () => {
    const row = ledger
      .split('\n')
      .find((line) => line.startsWith('| 1.fleet '));
    assert.throws(
      () => checkDelivery(ledger.replace(row, '')),
      /Missing requirements/
    );
    assert.throws(() => checkDelivery(`${ledger}\n${row}`), /duplicate/);
    assert.throws(
      () => checkDelivery(ledger, { exists: () => false }),
      /Missing evidence/
    );
    for (const state of ['external', 'partial', '']) {
      assert.throws(
        () => checkDelivery(ledger.replace(row, row.replace('checked', state))),
        /Unfinished/
      );
    }
  });
  it('keeps strict and pre-publication gates separate from human PR prerequisites', () => {
    const live = { key: '19.private' };
    const publication = [{ key: '19.publish' }, { key: '9.publisher' }];
    const pending = [live, ...publication];
    assert.deepEqual(blockers(pending, 'pull_request'), []);
    assert.deepEqual(blockers(pending, 'push'), pending);
    assert.deepEqual(blockers(pending, undefined), pending);
    assert.deepEqual(blockers(pending, 'workflow_dispatch', true), [live]);
    assert.deepEqual(blockers(publication, 'push', true), []);
  });
  it('requires an independent report before accepting a live criterion', () => {
    const item = '19.private';
    const missing = ledger.replace(
      /19\.private \| checked/,
      '19.private | external'
    );
    assert.ok(checkDelivery(missing).some((entry) => entry.key === item));
    const claimed = missing.replace(
      '19.private | external',
      '19.private | checked'
    );
    const report = {
      key: item,
      revision: 'a'.repeat(40),
      run: 'https://example.org/run',
      result: 'success',
      observed: 'private job succeeded',
    };
    const load = (path) =>
      path.endsWith('/19.private.json') ? JSON.stringify(report) : read(path);
    assert.ok(
      !checkDelivery(claimed, { load }).some((entry) => entry.key === item)
    );
    report.result = 'failure';
    assert.throws(
      () => checkDelivery(claimed, { load }),
      /Invalid external verification/
    );
  });
});
