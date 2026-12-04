// Finite three-entry regression for GHSA-3wwj-8j6r-q339; writes only owned fixtures.
import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function header(path, type, link = '') {
  const block = Buffer.alloc(512);
  block.write(path);
  for (const [offset, length, value] of [
    [100, 8, 0o755],
    [108, 8, 0],
    [116, 8, 0],
    [124, 12, 0],
    [136, 12, 0],
  ]) {
    block.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset);
  }
  block.fill(32, 148, 156);
  block.write(type, 156);
  block.write(link, 157);
  block.write('ustar\0', 257);
  block.write('00', 263);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

export async function assertContained(extract) {
  const root = await mkdtemp(join(tmpdir(), 'tar-containment-'));
  try {
    const cwd = join(root, 'out');
    await mkdir(cwd);
    const file = join(root, 'chain.tar');
    await writeFile(
      file,
      Buffer.concat([
        header('sub/', '5'),
        header('sub/up', '2', '..'),
        header('esc', '2', 'sub/up/..'),
        Buffer.alloc(1024),
      ])
    );
    const warnings = [];
    await extract({ file, cwd, onwarn: (...args) => warnings.push(args) });
    await assert.rejects(lstat(join(cwd, 'esc')), { code: 'ENOENT' });
    assert.ok(warnings.length > 0, 'Unsafe link must be reported');
    console.log('Tar chained-symlink containment regression passed.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const require = createRequire(import.meta.url);
  await assertContained(require(resolve(process.argv[2])).extract);
}
