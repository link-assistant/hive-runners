import { readFile } from 'node:fs/promises';
import { withWorkspace } from './workspace.js';

/** Pass only locale, path and SSH agent settings through to Ansible. */
export function processEnvironment(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) =>
      /^(PATH|HOME|LANG|LC_.*|TMPDIR|USER|SSH_AUTH_SOCK|SSL_CERT_.*|SYSTEMROOT|WINDIR)$/i.test(
        key
      )
    )
  );
}

/**
 * Run one Ansible playbook with strict SSH host checking. The inventory,
 * known hosts, optional identity and variables live in a private temporary
 * workspace that is removed afterwards; `secrets` reach the playbook through
 * the environment only.
 */
export function runPlaybook({
  run,
  env,
  path,
  tags,
  inventory,
  variables,
  knownHosts,
  secrets = {},
}) {
  return withWorkspace(async ({ save }) => {
    const inventoryPath = await save(
      'inventory.json',
      JSON.stringify(inventory)
    );
    const knownHostsPath =
      knownHosts && (await save('known_hosts', knownHosts));
    const identity =
      env.HIVE_SSH_PRIVATE_KEY_FILE &&
      (await save('identity', await readFile(env.HIVE_SSH_PRIVATE_KEY_FILE)));
    const variablesPath = await save(
      'variables.json',
      JSON.stringify(variables)
    );
    return run(
      'ansible-playbook',
      [
        '-i',
        inventoryPath,
        path,
        '--tags',
        tags,
        '--extra-vars',
        `@${variablesPath}`,
      ],
      {
        env: {
          ...processEnvironment(env),
          ...secrets,
          ANSIBLE_HOST_KEY_CHECKING: 'True',
          ANSIBLE_NOCOLOR: '1',
          ANSIBLE_SSH_ARGS: `-o BatchMode=yes -o StrictHostKeyChecking=yes${identity ? ` -i '${identity}' -o IdentitiesOnly=yes` : ''}${knownHostsPath ? ` -o 'UserKnownHostsFile=${knownHostsPath}'` : ''}`,
        },
      }
    );
  });
}
