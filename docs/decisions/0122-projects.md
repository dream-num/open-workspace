# 0122 One project workspace with independent source permissions

Date: 2026-12-17. Status: implemented in the working tree. Updates [0117](0117-decision-goals-identity-and-reports.md).

## Context

A project can begin without a question for a decision maker. It may later need a series of approvals, an informal agreement, or just a review. A second project store would duplicate sharing, people, links and reports. Copying an entire workspace from a similar project could introduce stale recipients and private information.

## Decision

Use [Projects](../../modules/projects/README.md) as the sole application for organizing this work. Reuse existing record services for actual choices, proposals, policies and rationale. Approvals owns submission and routing. Authorization supplies grants for people, groups, departments and members. A reference to a project group carries no grant by itself. The shared drives list moves to `#/shared-drives`.

Preserve file versions when linked. Migrations 862–864 keep existing references, settings, grants and suite overrides. A previous reference without a stored copy remains a reference. Linking that same revision again with export access preserves it under its original binding ID. Both original and current source custodians and shared drives participate in retention checks. Ordinary retrieval still requires current source rights. Record event changes once through Calendar and Knowledge. Allow a report or approval time to select historical data without an additional confirmation step.

## Project entry points

The owner retired the standalone decision composer in Projects and Chat. This supersedes the manual composer and Chat action in DEC-BP-006 and the corresponding step in DEC-BP-AT-09a. Project participants start approvals from the project and can still link evidence from Chat. The register keeps the original sources, options, rationale and permissions of existing records. Programmatic record creation and the approval routing service remain available.

Admin lists the project creation policy. Existing authorized links to decision rights and type configuration retain their suite and privilege checks. Keeping these links allows administrators to maintain policies that still apply to saved records.

## Consequences

Existing workspace data and its identifiers survive. Tools use the `projects` namespace, including `projects.project.create` and `projects.material.read`. Program callers and pre-release integrations must update old capability IDs. The original authorization, retention and legal hold rules continue to govern access and deletion. A historical project offers a checklist and references. Its permissions stay with the original project.
