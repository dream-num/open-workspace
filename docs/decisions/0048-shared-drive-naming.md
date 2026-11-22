# 0048 Shared drives is the interface name

Date: 2026-11-22. Status: accepted.

## Context

W15 gives organization-owned Team Drives the existing Projects catalog entries and routes ([decision 0040](0040-team-drive-ownership.md)). Drive and Admin used both names. Google Drive has separate destinations for Shared drives and its Gemini Projects.

## Decision

The owner chose Shared drives in Drive and Admin, using Google's standard English and Simplified Chinese names. Shared with me keeps its existing name for items other people share with you.

- [Google Drive in English](https://support.google.com/a/users/answer/7212025?hl=en)
- [Google Drive in Simplified Chinese](https://support.google.com/a/users/answer/9310249?hl=zh-Hans)

## Consequences

The catalog kind and its capability input field remain `project`. The `#/projects` and `#/project/<id>` links and the Admin page identifier continue to work. The other built-in interface locales use the existing catalog fallback. The [Drive reference](../ui/drive.md#shared-drives) describes the measured screens.
