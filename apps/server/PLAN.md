# One-machine installation plan

| Work | Acceptance |
| --- | --- |
| Build and start the local npm package with its assets | CL-11 installs on a clean Node 24 machine, opens the workspace and retains SQLite data after restart. The same package accepts PostgreSQL settings. |
| Bootstrap the first administrator and install a service | The printed link can be claimed once and the installed service starts the chosen data directory after a restart. |
| Upgrade the installation | A staged service moves from a fixture version to the current package in a private registry. Its signed-in session, file and secret key survive the upgrade on SQLite and PostgreSQL. A failed replacement restores that working version. |
| Add optional services | Media, recorder, speech and chat each need their own service distribution and a local join. `add mail --test` (E1) fetches Stalwart's pinned release, checked by its checksum, and runs it on the loopback address beside the server. |
| Join a cluster | N2: `init`, `token`, `join`, `leave`, `node remove` and `status` from this package's command (`apps/api/src/cluster-cli.ts`, compiled into the package). |
| Enable a cluster | CL-13 depends on N1 and N2: `cluster enable` moving a machine's SQLite and files is still to do. |

Track tested steps and release decisions in [#51](https://github.com/dream-num/open-workspace/issues/51).
