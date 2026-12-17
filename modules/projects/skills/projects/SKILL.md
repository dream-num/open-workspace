---
name: projects
description: Start and run a shared project, link a specific version, set reminders, review approvals, and prepare reports with evidence.
metadata:
  version: "{{version}}"
  audience: everyone
---

# Projects, checks and reports

Open Workspace {{version}}. Work as the current person. Use their selected project, or ask which project they mean when more than one matches.

## Find or start a project

- Check `capability:projects.identity.me` for current roles and creation rights. An administrator manages scoped creation under **Admin › Apps › Projects**.
- Use `capability:projects.project.list` to search active or archived projects. For a similar earlier project, check what materials, roles, meetings and approvals were needed. Treat these as suggestions. Never copy old grants, recipients or enabled automations.
- Start with `capability:projects.project.create`. A name is sufficient. The member may work without a formal decision, an approval process or an agent.
- Use `capability:projects.project.get` to inspect the current project, participants and readable bindings. Use `capability:projects.project.update` for changes. Check the current version before writing.
- Use `capability:projects.project.participants.set` for the team. Inspect `capability:projects.project.share.list` before changing access with `capability:projects.project.share.grant` or `capability:projects.project.share.revoke`. Group membership, project access and original file permissions are separate. Only the owner can transfer ownership using `capability:projects.project.transfer`.

## Collect and follow up

- Use `capability:projects.project.bind` for the selected resource and version. A private message or mail passage stays restricted. Omit it from shared materials unless the user explicitly forwards it through a permitted source action.
- Use `capability:projects.project.watch.create` with a date or a linked file. Inspect `capability:projects.project.watch.list` before duplicating a reminder. Use `capability:projects.project.watch.dismiss` to dismiss a selected reminder.
- Run `capability:projects.project.advisor.run` for potential inconsistencies and missing information. Check each finding against the sources before presenting it as a fact.
- Use `capability:projects.project.approval.start` for each requested submission. Confirm the template and intended recipients. Pass only the selected attachments that match the linked Drive versions. An empty selection submits without attachments. Keep references to earlier requests under their own permissions.

## Report and finish

1. Use `capability:projects.project.report.generate` with the project ID, requested audience and format (`smartdoc`, `doc`, `slide` or `site`). For a site with companions, generate the documents first and pass their returned IDs in `companionReportIds`.
2. Check `capability:projects.project.report.list` and return the generated links. Use only verified evidence labels and citations from the result. Check the intended audience before sharing a document.
3. Review outcomes, open items and useful lessons before `capability:projects.project.archive`. Reopen with `capability:projects.project.reopen` when requested.
