import { extname } from 'node:path';
import { readFile } from 'node:fs/promises';
import { decode, encode, encodeLine } from 'lino-objects-codec';

export const linoMediaType = 'text/vnd.links-notation';

export function formatNotation(value) {
  return `${encode({ obj: value })}\n`;
}

export function formatRecord(value) {
  return encodeLine({ obj: value });
}

export function parseNotation(notation) {
  return decode({ notation });
}

const isEntry = (value) =>
  Array.isArray(value) && value.length >= 2 && typeof value[0] === 'string';
const isAtom = (value) => !Array.isArray(value);
const keyName = /^[a-z][A-Za-z0-9]*$/;
const isRecord = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function compactObject(entries) {
  const result = {};
  const repeated = new Set();
  for (const [key, ...rest] of entries) {
    const value = compactValue(rest);
    if (!Object.hasOwn(result, key)) {
      result[key] = value;
    } else if (
      isRecord(result[key]) &&
      isRecord(value) &&
      Object.keys(value).every((name) => !Object.hasOwn(result[key], name))
    ) {
      // `(pool ci ...) (pool deploy ...)` collects named sections.
      Object.assign(result[key], value);
    } else if (repeated.has(key)) {
      // A repeated key such as `(label heavy 2) (label gpu 4)` keeps every value.
      result[key].push(value);
    } else {
      repeated.add(key);
      result[key] = [result[key], value];
    }
  }
  return result;
}

function compactValue(rest) {
  if (rest.length === 1) {
    const [value] = rest;
    if (isAtom(value)) {
      return value;
    }
    // `(heavy (cpuMillis 1000))` is a one-field object, `(ram (61.8% enqueue))`
    // and `(labels (ci heavy))` are lists.
    const field =
      value.length === 2 &&
      typeof value[0] === 'string' &&
      keyName.test(value[0]) &&
      typeof value[1] !== 'string';
    if (value.every(isAtom) && !field) {
      return value;
    }
    return compactObject(isEntry(value) ? [value] : value);
  }
  if (rest.every(isEntry)) {
    return compactObject(rest);
  }
  if (rest.every(isAtom)) {
    return rest;
  }
  // `(pool ci (kind persistent) (count 4))` names a section: {ci: {...}}.
  const names = rest.findIndex((value) => !isAtom(value));
  if (
    names > 0 &&
    rest.slice(0, names).every((value) => typeof value === 'string') &&
    rest.slice(names).every(isEntry)
  ) {
    return rest
      .slice(0, names)
      .reduceRight(
        (value, name) => ({ [name]: value }),
        compactObject(rest.slice(names))
      );
  }
  throw new Error('Mixed values and nested links in compact notation');
}

/**
 * Convert the compact `(key value) (key (nested value))` form, as written in
 * issue examples, into the object form that `lino-objects-codec` produces for
 * `key ( nested value )` blocks. Objects pass through unchanged.
 */
export function fromCompact(value) {
  if (!Array.isArray(value)) {
    return value;
  }
  if (isEntry(value) && value.slice(1).every(isEntry)) {
    return compactObject([value]);
  }
  if (value.every(isEntry)) {
    return compactObject(value);
  }
  throw new Error('Unsupported compact notation document');
}

export async function readData(path) {
  const text = await readFile(path, 'utf8');
  return extname(path).toLowerCase() === '.json'
    ? JSON.parse(text)
    : fromCompact(parseNotation(text));
}
