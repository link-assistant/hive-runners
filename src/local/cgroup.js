import { slicePath } from '../slices.js';
import { requireValue } from '../validation.js';

export async function cgroupMemory({ slice, jobSlice }, { read }) {
  const base = `/sys/fs/cgroup/${slicePath(slice)}`;
  const value = async (name) => (await read(`${base}/${name}`, 'utf8')).trim();
  const current = await value('memory.current');
  const high = await value('memory.high');
  const limit = high === 'max' ? await value('memory.max') : high;
  requireValue(
    /^[0-9]+$/.test(current) && Number.isSafeInteger(Number(current)),
    `Invalid memory.current on ${slice}`
  );
  requireValue(
    /^[0-9]+$/.test(limit) &&
      Number.isSafeInteger(Number(limit)) &&
      Number(limit) > 0,
    `Set MemoryHigh or MemoryMax on ${slice} for pooled admission`
  );
  const reading = { used: Number(current), total: Number(limit) };
  if (jobSlice) {
    // cgroup v2 reports whether the subtree contains any live processes.
    // This is a lower bound on jobs, sufficient for the idle-host check.
    const path = `/sys/fs/cgroup/${slicePath(jobSlice)}/cgroup.events`;
    const entries = (await read(path, 'utf8'))
      .split('\n')
      .filter((line) => line.startsWith('populated'));
    requireValue(
      entries.length === 1 && /^populated [01]$/.test(entries[0]),
      `Missing or invalid populated flag on ${jobSlice}`
    );
    reading.activeJobs = Number(entries[0].at(-1));
  }
  return reading;
}
