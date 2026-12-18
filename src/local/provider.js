import { isAbsolute } from 'node:path';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { requireValue } from '../config.js';
import { githubClient } from '../github.js';
import { gitlabClient } from '../gitlab.js';
import { HttpError } from '../http.js';
import { labelList, matchesLabels } from '../labels.js';

async function credential(path) {
  requireValue(
    isAbsolute(path),
    'Use an absolute administrator token file path'
  );
  // O_NOFOLLOW is unavailable on Windows. There the directory must have a private ACL.
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  );
  try {
    const info = await file.stat();
    requireValue(
      info.isFile() &&
        info.size > 0 &&
        info.size <= 8192 &&
        (process.platform === 'win32' || (info.mode & 0o077) === 0),
      'Administrator token requires a private regular file'
    );
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await file.read(buffer);
    const token = buffer.subarray(0, bytesRead).toString('utf8').trim();
    requireValue(
      bytesRead < buffer.length && /^[!-~]+$/.test(token),
      'Invalid administrator token'
    );
    return token;
  } finally {
    await file.close();
  }
}

const jobId = ({ id }) => {
  requireValue(Number.isSafeInteger(id) && id > 0, 'Invalid provider job ID');
  return String(id);
};

// A queued job keeps its labels so the controller can route it to the pool
// with the highest priority and, with hostLabel, to the named node.
const demandOf = (job, labels) => ({
  id: jobId(job),
  labels: labels.filter((label) => typeof label === 'string'),
});

function poolLabels(pool) {
  if (pool.platform !== 'github') {
    return pool.labels;
  }
  const os = { linux: 'Linux', darwin: 'macOS', windows: 'Windows' }[pool.os];
  const arch = { amd64: 'X64', arm64: 'ARM64' }[pool.arch];
  return labelList([...pool.labels, 'self-hosted', os, arch]);
}

// Supply the labels to GitHub explicitly when obtaining the JIT registration.
export function runnerLabels(pool, lease) {
  const labels = poolLabels(pool);
  return pool.hostLabel ? [...labels, lease.node] : labels;
}

function accepts(pool, labels) {
  return pool.nodes.some((node) =>
    matchesLabels(labels, runnerLabels(pool, { node }), {
      implicit: false,
      caseSensitive: pool.platform === 'gitlab',
    })
  );
}

async function deleteMatching(records, lease, remove, nameField) {
  const matching = records.filter((record) => record[nameField] === lease.id);
  requireValue(matching.length <= 1, 'Ambiguous provider runner record');
  if (matching.length) {
    try {
      await remove(matching[0].id);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) {
        throw error;
      }
    }
  }
}

function githubProvider(client, pool) {
  return {
    async queued() {
      await client.requirePrivateRepo(pool.scope);
      const runs = await Promise.all(
        ['queued', 'in_progress'].map((status) =>
          client.listWorkflowRuns(pool.scope, status)
        )
      );
      const queued = [];
      for (const run of new Set(runs.flat().map(jobId))) {
        for (const job of await client.listWorkflowJobs(
          pool.scope,
          Number(run)
        )) {
          if (job.status === 'queued' && accepts(pool, job.labels)) {
            queued.push(demandOf(job, job.labels));
          }
        }
        if (queued.length >= pool.slots) {
          break;
        }
      }
      return queued;
    },
    apiUsage: () => client.rateLimit(),
    async register(lease) {
      await client.requirePrivateRepo(pool.scope);
      return (
        await client.generateJitConfig(
          pool.scope,
          lease.id,
          runnerLabels(pool, lease)
        )
      ).encoded_jit_config;
    },
    async cleanup(lease) {
      await deleteMatching(
        await client.listRunners(pool.scope),
        lease,
        (id) => client.deleteRunner(pool.scope, id),
        'name'
      );
    },
  };
}

function gitlabProvider(client, pool) {
  return {
    apiUsage: () => client.rateLimit(),
    async queued() {
      await client.privateScope(pool.scope, 'project');
      return (await client.pendingJobs(pool.scope))
        .filter(
          (job) =>
            job.status === 'pending' &&
            !job.runner &&
            accepts(pool, job.tag_list)
        )
        .map((job) => demandOf(job, job.tag_list));
    },
    async register(lease) {
      return (
        await client.createRunner(
          pool.scope,
          'project',
          runnerLabels(pool, lease),
          lease.id
        )
      ).token;
    },
    async cleanup(lease) {
      await deleteMatching(
        await client.listRunners(pool.scope),
        lease,
        client.deleteRunner,
        'description'
      );
    },
  };
}

export async function providerFor(pool, { fetcher }) {
  const token = await credential(pool.tokenFile);
  return pool.platform === 'github'
    ? githubProvider(githubClient(token, fetcher), pool)
    : gitlabProvider(gitlabClient(pool.origin, token, fetcher), pool);
}
