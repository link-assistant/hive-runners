# Desktop dependency compatibility

## Archive adapter inventory

The scoped `tar` override uses patched tar 8.2.1 instead of vulnerable tar 7.
The native adapter in `tar/index.cjs` supports every call in the locked consumers:

| Consumer                                        | Supported contract                                                                                   | Verification                                                                                                                    |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Capacitor templates and Swift package templates | Promise-based file extraction with `file` and `cwd`                                                  | The probe invokes Capacitor's actual `extractTemplate` and checks binary bytes.                                                 |
| electron-builder archives and downloaded tools  | Promise-based creation (`file`, `cwd`, `portable`, `prefix`) and extraction (`file`, `cwd`, `strip`) | Gzip roundtrip with prefixed paths and stripped extraction.                                                                     |
| node-gyp header downloads                       | File or Node writable extraction with `cwd`, `strip`, `filter`, `onwarn`                             | Both call shapes, filtered binary headers, backpressure, finish after disk writes, malformed archives and upstream read errors. |

The stream adapter passes a bounded web stream to tar 8 and propagates completion
and errors to the Node pipeline. Tar 8 owns parsing, decompression and filesystem
security. There is no copied tar 7 parser. This is not a general tar 7 replacement:
callbacks, synchronous calls, other exports and unreviewed options are unsupported
and fail explicitly. `gzip` creation and strict extraction are also supported for
the regression fixtures. No inventoried consumer behavior is missing or carried.
Capacitor 9 now uses tar 8 directly. Remove the adapter when both remaining consumers adopt tar 8 themselves; re-inventory
call sites before upgrading them.

`scripts/check-tar-compat.mjs` runs inside the existing desktop compatibility
probe in CI. It uses finite local files and no downloads or native compilation.
The three-entry chained-symlink fixture in `experiments/tar-symlink-probe.mjs`
fails against the previous tar 7.5.22 and verifies tar 8 refuses the escaping link.

Development and packaging use Node.js 26.15.1, as documented in CONTRIBUTING.md.
The scoped overrides in `../package.json` retain electron-builder and
electron-winstaller while removing their deprecated glob 7, inflight and
rimraf 2 dependency chains.

`@electron/asar` 4.3.4 is a released ESM implementation. app-builder-lib loads
it through a dynamic import, and electron-winstaller loads it through
`require()`, which Node 26.15.1 supports for ESM. The desktop probe
(`scripts/check-desktop-compat.mjs`) runs the actual builder's
`createPackageFromStreams` call, packed/unpacked byte reads, archive metadata
checks and the electron-winstaller import. CI also packages the application on
Linux, macOS and Windows. Remove this override when the consumers adopt a
maintained ASAR version themselves.

## Native cleanup adapter inventory

Only `temp` 0.9.4 receives the local `temp-rimraf` adapter. Its four cleanup
call sites use literal paths, callback or synchronous removal and
`maxBusyTries: 6`. The adapter maps these contracts to Node's `fs.rm` /
`fs.rmSync`, including recursive removal, missing-path success and bounded
busy-file retries. `tests/temp-cleanup.test.js` covers both APIs, literal
bracket characters, missing paths and symlink removal without deleting its
target. The desktop probe additionally runs temp's actual async file/directory
and synchronous directory cleanup implementations.

This is a narrow adapter, not a general rimraf replacement. Glob patterns and
other rimraf options are unsupported; unknown options and invalid retry counts
fail explicitly before deletion. The override is scoped to the reviewed
consumer. Remove it when temp or its consumer replaces the obsolete dependency,
and keep the refusal and filesystem tests.

Run `node --pending-deprecation --throw-deprecation scripts/check-desktop-compat.mjs`
from the repository root after installing this example, and
`node --test tests/temp-cleanup.test.js`. The deprecated-package gate
(`tests/deprecated-packages.test.js`) covers all three npm lockfiles and permits
no deprecated dependency.

Sources: [ASAR releases](https://github.com/electron/asar/releases),
[temp cleanup implementation](https://github.com/bruce/node-temp/blob/master/lib/temp.js),
[Node removal API](https://nodejs.org/docs/latest-v26.x/api/fs.html#fsrmpath-options-callback).
