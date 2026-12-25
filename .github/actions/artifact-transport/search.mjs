// Track directory ancestry to preserve desktop symlinks without following cycles.
import { Minimatch } from 'minimatch';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

function pattern(line) {
  const prefix = line.match(/^!*/)[0].length;
  const file = line.slice(prefix).replace(/^~(?=[/\\]|$)/, () => homedir());
  if (!file) {
    throw new Error('Empty artifact pattern');
  }
  const absolute = path.resolve(file);
  const parts = absolute.split(path.sep);
  const wildcard = parts.findIndex((part) => /[*?[]/.test(part));
  const root =
    wildcard < 0
      ? absolute
      : parts.slice(0, wildcard).join(path.sep) || path.parse(absolute).root;
  const options = {
    nobrace: true,
    noext: true,
    nonegate: true,
    nocomment: true,
    windowsPathsNoEscape: process.platform === 'win32',
    nocase: process.platform === 'win32',
  };
  const match = new Minimatch(absolute, options);
  const descendants = new Minimatch(path.join(absolute, '**'), options);
  return {
    root,
    include: prefix % 2 === 0,
    matches: (item) => match.match(item) || descendants.match(item),
  };
}

async function visit(item, options, ancestors, accept) {
  let info;
  try {
    info = await (options.followSymbolicLinks ? stat : lstat)(item);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) {
      if (
        !options.omitBrokenSymbolicLinks &&
        (await lstat(item).catch(() => null))?.isSymbolicLink()
      ) {
        throw error;
      }
      return;
    }
    throw error;
  }
  if (info.isFile()) {
    accept(item);
  } else if (info.isDirectory()) {
    const target = await realpath(item);
    if (ancestors.has(target)) {
      return;
    }
    ancestors.add(target);
    for (const name of await readdir(item)) {
      if (!name.startsWith('.')) {
        await visit(path.join(item, name), options, ancestors, accept);
      }
    }
    ancestors.delete(target);
  }
}

export function artifactSearch(input, options) {
  const patterns = input
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map(pattern)
    .reverse();
  const roots = new Set(patterns.filter((p) => p.include).map((p) => p.root));
  return {
    getSearchPaths: () => [...roots],
    async glob() {
      const files = new Set();
      for (const root of roots) {
        if (
          path
            .relative(process.cwd(), root)
            .split(path.sep)
            .some((part) => part !== '..' && part.startsWith('.'))
        ) {
          continue;
        }
        await visit(root, options, new Set(), (item) => {
          if (patterns.find((p) => p.matches(item))?.include) {
            files.add(item);
          }
        });
      }
      return [...files].sort();
    },
  };
}
