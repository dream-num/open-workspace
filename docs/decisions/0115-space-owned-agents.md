# 0115 Let a Chat space own its agent

Date 2026-12-14. [CA9](https://github.com/dream-num/open-workspace/issues/1424) extends [0072](0072-the-agent-hosts-and-manages.md) for AGH-002, AGH-004 and AGH-200 through AGH-204.

## Decision

A manager may enable a dedicated agent in an unencrypted space. The organization controls availability with `chat.agents.allowed`. Turning that setting off pauses existing agents and prevents new appointments. Turning it back on resumes unexpired appointments. A manager or organization administrator can still stop one while paused. Appointment duration, the one-agent limit, mention mode, managed mode and existing action policies still apply.

Chat and Identity derive a stable principal from the workspace and conversation ids. The principal has no login, OAuth client, token or personal memory. The appointment records who enabled it for audit. Current managers control it, including renewal. A manager leaving or losing their role does not terminate a dedicated identity. Removing the space, stopping the agent or letting its appointment expire ends its authority. A later appointment of the same principal has a different delegation id.

Chat issues a read-only context scoped to that appointment. It reads from the latest history start among active members. Authorization can give this reader at most viewer access through this conversation's file grants. Ordinary service accounts retain their existing explicit grants. Knowledge still checks the shared audience before generation and publication. The agent does not probe the manager's private sources for a fallback. The model queue rechecks the exact delegation. A public answer remains a message under the space's history policy (AGH-011). Granting history to new members may expose old answers even when those readers cannot open the cited files.

## Presentation (CA12)

A manager can change the dedicated assistant's public name and face through the existing appointment. Keeping these fields on the Chat record avoids granting managers access to an appointer's account or the organization's service account. A separate profile service would duplicate the appointment's access checks and revision. The editor is a lazy Copilot contribution so both hosts can use the same controls without a dependency between modules.

## Alternatives and consequences

A manager's personal agent depends on that manager's standing. An organization service account can carry permissions across rooms and supports external credentials. The dedicated principal reuses the existing role, storage and execution pipeline without either dependency. It cannot create a decision log in a person's Drive.

Existing appointments and calls that omit `agent` keep their meaning. A manager selects the id in `chat.agent.get` → `offers.space` when calling `chat.agent.appoint`. Consumers must recognize the additional `space` kind and the `spaceAgent` sender flag. Existing text and JSON columns on SQLite and PostgreSQL accept them without a schema change.
