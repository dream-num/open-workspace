# 0066 The Open Workspace source is licensed under MIT

Date: 2026-11-25. Status: accepted.

## Context

The project needs a source license for people and companies who want to run, change and distribute Open Workspace. The Univer development license in [decision 0007](0007-development-license.md) covers use of the SDK. [Decision 0019](0019-licenses.md) records which dependencies the workspace can ship. Both left the project's own license open.

## Decision

The owner chose the [MIT License](../../LICENSE) for Open Workspace's original code and documentation. The root package declares the SPDX identifier `MIT`.

## Consequences

People and companies may use, modify and distribute the project's original work under MIT, including commercially. Copies or substantial portions must carry the copyright and permission notices. SDK packages, their runtime license material and other third-party components retain their own terms, recorded in the [dependency inventory](../licenses.md).
