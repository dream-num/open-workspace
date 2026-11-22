# Recording design

Selecting Recording installs Calls. Call participation and permission to access the resulting recording are separate.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

The recorder is an optional service reached by URL.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).
