# Recording design

Selecting Recording installs Calls. Call participation and permission to access the resulting recording are separate.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

The recorder is an optional service reached by URL.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

Each artifact module registers its authoritative resource placement, source and revision with `ARTIFACT_PERMISSIONS`. W5 reads current grants. Sharing checks both the artifact and its source. R5 to R7 register the scheduler’s task authorities and current region policy before their services can process a delegated job. Their checks retain the service, task, requesting person, parent call, resource revision and model in the audit.
