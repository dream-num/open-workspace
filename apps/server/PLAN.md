# One-machine installation plan

| Work | Acceptance |
| --- | --- |
| Build and start the local npm package with its assets | CL-11 installs on a clean Node 22 machine, opens the workspace and retains SQLite data after restart. The same package accepts PostgreSQL settings. |
| Bootstrap the first administrator and install a service | The printed link can be claimed once and the installed service starts the chosen data directory after a restart. |
| Manage the installation and its optional services | The license stays in the deployment data directory. Upgrade and service commands retain configuration and persistent data. |
| Enable a cluster | CL-13 depends on N1 and N2. |

Track tested steps and release decisions in [#51](https://github.com/dream-num/open-workspace/issues/51).
