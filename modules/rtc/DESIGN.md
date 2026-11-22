# Calls design

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

R3 and R4 add signaling and media transport.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).
