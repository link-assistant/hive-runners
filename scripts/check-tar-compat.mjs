// Bounded archive fixtures for the actual desktop/mobile dependency graph.
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { URL } from 'node:url';
import { assertContained } from '../experiments/tar-symlink-probe.mjs';

const require = createRequire(
  new URL('../examples/universal-app/package.json', import.meta.url)
);
const consumerTar = (name) => createRequire(require.resolve(name))('tar');
const builder = consumerTar('app-builder-lib');
const capacitor = consumerTar('@capacitor/cli');
const rebuild = createRequire(require.resolve('@electron/rebuild'));
const gyp = createRequire(rebuild.resolve('node-gyp'))('tar');
// Match node-gyp's download path. The checksum covers even trailing bytes.
function extractHeaders(options) {
  return async (source) => {
    await gyp.extract({
      ...options,
      input: source.iterator({ destroyOnReturn: false }),
    });
    for await (const chunk of source) {
      assert.ok(Buffer.isBuffer(chunk));
    }
  };
}
await assertContained(builder.extract);
const root = await mkdtemp(join(tmpdir(), 'tar-compat-'));
try {
  const source = join(root, 'source');
  await mkdir(join(source, 'nested'), { recursive: true });
  const bytes = Buffer.from([0, 255, 13, 10, 128]);
  await writeFile(join(source, 'nested/header.h'), bytes);
  await writeFile(join(source, 'ignored.txt'), 'not a header');
  const file = join(root, 'fixture.tar.gz');
  await builder.create(
    { file, cwd: source, portable: true, prefix: 'package', gzip: true },
    ['.']
  );
  const { extractTemplate } = require('@capacitor/cli/dist/util/template.js');
  const template = join(root, 'template');
  await extractTemplate(file, template);
  assert.deepEqual(
    await readFile(join(template, 'package/nested/header.h')),
    bytes
  );
  const unpacked = join(root, 'builder');
  await mkdir(unpacked);
  await builder.extract({ file, cwd: unpacked, strip: 1 });
  assert.deepEqual(await readFile(join(unpacked, 'nested/header.h')), bytes);
  for (const streamed of [false, true]) {
    const cwd = join(root, `gyp-${streamed}`);
    await mkdir(cwd);
    const seen = [];
    const options = {
      cwd,
      strip: 1,
      filter: (path) => path.endsWith('.h'),
      onwarn: (...warning) => seen.push(warning),
    };
    if (streamed) {
      await pipeline(
        createReadStream(file, { highWaterMark: 64 }),
        extractHeaders(options)
      );
    } else {
      await gyp.extract({ ...options, file });
    }
    assert.deepEqual(await readFile(join(cwd, 'nested/header.h')), bytes);
    await assert.rejects(lstat(join(cwd, 'ignored.txt')), { code: 'ENOENT' });
    assert.deepEqual(seen, []);
  }
  const broken = join(root, 'broken.tar');
  await writeFile(broken, Buffer.alloc(512, 255));
  await assert.rejects(capacitor.extract({ file: broken, cwd: template }));
  await assert.rejects(
    pipeline(createReadStream(broken), extractHeaders({ cwd: template }))
  );
  await assert.rejects(
    pipeline(
      createReadStream(join(root, 'missing')),
      extractHeaders({ cwd: template })
    ),
    { code: 'ENOENT' }
  );
  for (const operation of ['create', 'extract']) {
    assert.throws(() => builder[operation]({ sync: true }), /Unsupported/);
    assert.throws(
      () => builder[operation]({ preservePaths: true }),
      /Unsupported/
    );
  }
  console.log(
    'Tar consumers: file/stream bytes, filtering, completion and failures passed.'
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
