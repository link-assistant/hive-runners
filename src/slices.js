import { requireValue } from './validation.js';

export const sliceName = /^[a-z][a-z0-9_]*(?:-[a-z0-9_]+)*\.slice$/;

/**
 * Map a systemd slice to its cgroup v2 directory. systemd nests slices by
 * dash-separated prefixes: `system-ci.slice` is `system.slice/system-ci.slice`.
 */
export function slicePath(slice) {
  requireValue(
    typeof slice === 'string' && sliceName.test(slice) && slice.length <= 100,
    'Invalid systemd slice name'
  );
  const parts = slice.slice(0, -'.slice'.length).split('-');
  return parts
    .map((_, index) => `${parts.slice(0, index + 1).join('-')}.slice`)
    .join('/');
}
