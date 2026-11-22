# Meeting minutes design

Selecting Meeting minutes installs Transcription and AI models. Minutes refer to the transcript as evidence.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

A summary will run as a queued task with its own authorization.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).
