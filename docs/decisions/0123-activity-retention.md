# 0123 Organization event retention and personal work reports

Date: 2026-12-17. Status: implemented in the working tree. Updates point 7 of [0021](0021-tasks-events-and-audit.md).

## Context

A fixed month of dispatched events can lose the start of a monthly review. A second activity archive would duplicate personal data. A message, file edit or scheduled meeting alone cannot establish what an employee delivered.

## Decision

Use the existing event outbox and audit records. Set the default retention of dispatched events to 90 days. Administrators can choose 30, 90, 180 or 365 days per organization. The hourly worker applies the organization's cutoff to dispatch time. Pending deliveries remain queued. Workbench bounds its history by publication time and reports the effective policy to the caller. Subscription replay and audit retention remain independent.

For personal reports, check completion, approval and authorship with the source service. Separate open work and supporting activity from verified outcomes. Approval establishes authorization. A business result such as receipt of payment requires its own evidence.

## Consequences

Shortening the window limits the next Workbench read and permits permanent removal on the next cleanup. Increasing it consumes more storage and cannot restore deleted events. Historical gaps may leave a lower bound or an unavailable metric. Reports stay editable and ask for confirmation when evidence is missing.
