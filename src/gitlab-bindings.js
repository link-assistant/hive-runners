import { integer, requireValue } from './validation.js';

// A GitLab runner's tags are server-side identity settings. Each host/class
// therefore needs its own identity when it advertises a different label set.
export function gitlabBindings(value) {
  if (value === undefined) {
    return {};
  }
  requireValue(
    value && typeof value === 'object' && !Array.isArray(value),
    'gitlabRunners must map inventory hosts to identities'
  );
  requireValue(
    Object.keys(value).length > 0,
    'gitlabRunners must not be empty'
  );
  const ids = Object.values(value).map((binding) => binding?.gitlabRunnerId);
  requireValue(
    new Set(ids).size === ids.length,
    'Each GitLab host needs its own runner ID'
  );
  return {
    gitlabRunners: Object.fromEntries(
      Object.entries(value).map(([host, binding]) => {
        requireValue(
          /^[a-z][a-z0-9-]{0,61}$/.test(host),
          'Invalid GitLab runner host'
        );
        requireValue(
          binding &&
            typeof binding === 'object' &&
            /^[A-Z_][A-Z0-9_]*$/.test(binding.credentialsEnv),
          'Invalid GitLab host token variable'
        );
        return [
          host,
          {
            gitlabRunnerId: integer(
              binding.gitlabRunnerId,
              1,
              Number.MAX_SAFE_INTEGER,
              'GitLab host runner ID'
            ),
            credentialsEnv: binding.credentialsEnv,
          },
        ];
      })
    ),
  };
}
