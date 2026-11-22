# Transcription design

Selecting Transcription installs Recording and AI models. The transcript belongs to the recording it derives from and has its own permissions.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

Speech recognition will use the speech model selected through the models service.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).
