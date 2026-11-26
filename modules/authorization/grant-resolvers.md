# Stored grant resources awaiting a resolver

AP2 step 1, with the declarations from AP1 commit `108224d1`. This inventory uses the composed server with accounts and every installed production module. It compares the grant vocabulary with the result of asking Authorization to read a nonexistent resource of each stored kind. An unsupported kind has no registered resolver. Capability IDs come from that same registry.

Of 127 stored vocabulary kinds, 114 lack a resolver. Across 574 production capabilities, 418 declare at least one of those kinds. A delegated input selecting such an act receives `forbidden` with `approve_yourself` even with a matching item. A conditional act affects only the inputs selecting it.

## Missing resolvers

| Stored kind | Capabilities declaring the kind |
| --- | --- |
| `admin.audit` | `admin.audit.export`, `admin.audit.list` |
| `admin.brand` | `admin.brand.color.check`, `admin.brand.get`, `admin.brand.image.set`, `admin.brand.settings.get`, `admin.brand.update` |
| `admin.indexing` | `admin.indexing.change`, `admin.indexing.get`, `admin.indexing.modules` |
| `admin.setting` | `admin.setting.history`, `admin.setting.list`, `admin.setting.preview` |
| `authorization.approval` | `authorization.approval.approve`, `authorization.approval.decline`, `authorization.approval.list`, `authorization.approval.revoke` |
| `authorization.grant` | `admin.access.explain`, `authorization.grant.list`, `recording.permission.check` |
| `authorization.protection` | `authorization.protection.list`, `authorization.protection.remove`, `authorization.protection.set` |
| `automation.approval` | `automation.admin.approval.decide`, `automation.admin.approval.list` |
| `automation.catalog` | `automation.function.list`, `automation.starter.list`, `automation.template.list` |
| `automation.connection` | `automation.admin.connection.create`, `automation.admin.connection.list`, `automation.admin.connection.remove`, `automation.admin.connection.rotate`, `automation.admin.connection.test`, `automation.admin.connection.update`, `automation.admin.connector.connection.create`, `automation.admin.connector.connection.remove`, `automation.admin.connector.connection.update`, `automation.admin.connector.connections`, `automation.agent.send`, `automation.connection.call`, `automation.connection.list`, `automation.connection.operations`, `automation.connection.read`, `automation.connection.wait`, `automation.connection.write`, `automation.connector.connect`, `automation.connector.disconnect`, `automation.connector.finish` |
| `automation.connector` | `automation.admin.connector.create`, `automation.admin.connector.list`, `automation.admin.connector.refresh`, `automation.admin.connector.remove`, `automation.admin.connector.update`, `automation.connector.add`, `automation.connector.change`, `automation.connector.delete`, `automation.connector.list` |
| `automation.decision` | `automation.decision.answer`, `automation.decision.ask`, `automation.decision.list`, `automation.judgment.list` |
| `automation.flow` | `automation.admin.flow.list`, `automation.admin.flow.pause`, `automation.agent.list`, `automation.flow.create`, `automation.flow.delete`, `automation.flow.draft`, `automation.flow.get`, `automation.flow.list`, `automation.flow.revision.list`, `automation.flow.run`, `automation.flow.turnoff`, `automation.flow.turnon`, `automation.flow.update`, `automation.flow.verify`, `automation.schedule.preview` |
| `automation.run` | `automation.run.cancel`, `automation.run.get`, `automation.run.list`, `automation.run.resume` |
| `calendar.businesscalendar` | `calendar.businesscalendar.compare`, `calendar.businesscalendar.get`, `calendar.businesscalendar.list`, `calendar.businesscalendar.save`, `calendar.workingday.add`, `calendar.workinghours.save` |
| `calendar.invitation` | `calendar.event.create`, `calendar.event.delete`, `calendar.event.respond`, `calendar.event.update` |
| `calendar.timezone` | `calendar.time.resolve`, `calendar.timezone.list` |
| `chat.message` | `chat.mention.list`, `chat.message.edit`, `chat.message.get`, `chat.message.locate`, `chat.message.remove`, `chat.message.search`, `chat.reaction.add`, `chat.reaction.remove`, `translation.message.translate` |
| `chat.preference` | `chat.preference.update` |
| `chat.thread` | `chat.message.send`, `chat.thread.follow`, `chat.thread.list` |
| `chat.voice` | `chat.voice.get`, `chat.voice.send` |
| `contacts.contact` | No production capability |
| `contacts.list` | No production capability |
| `copilot.activity` | `copilot.activity.list`, `copilot.activity.undo` |
| `copilot.context` | `copilot.context.resolve`, `copilot.time.resolve` |
| `copilot.memory` | `copilot.memory.list`, `copilot.memory.remove`, `copilot.memory.save` |
| `copilot.policy` | `copilot.approvals.get`, `copilot.approvals.set`, `copilot.policy.explain`, `copilot.policy.get`, `copilot.policy.update` |
| `copilot.profile` | `copilot.profile.read`, `copilot.profile.update`, `copilot.speech.get`, `copilot.speech.set` |
| `copilot.proposal` | `copilot.proposal.accept`, `copilot.proposal.decline`, `copilot.proposal.list` |
| `copilot.run` | `copilot.run.answer`, `copilot.run.cancel`, `copilot.run.read`, `copilot.run.speak`, `copilot.run.start`, `copilot.run.steer` |
| `copilot.skill` | `copilot.skill.copy`, `copilot.skill.create`, `copilot.skill.draft`, `copilot.skill.get`, `copilot.skill.list`, `copilot.skill.publish`, `copilot.skill.share`, `copilot.skill.template.list`, `copilot.skill.turnoff`, `copilot.skill.turnon`, `copilot.skill.unpublish`, `copilot.skill.update` |
| `drive.draft` | `drive.draft.copy`, `drive.draft.discard`, `drive.draft.get`, `drive.draft.keep`, `drive.draft.list` |
| `drive.drive` | `drive.admin.drive.get`, `drive.admin.drive.list`, `drive.admin.drive.member.add`, `drive.admin.drive.member.remove`, `drive.admin.drive.member.update`, `drive.admin.drive.setting.change`, `drive.drive.create`, `drive.drive.delete`, `drive.drive.get`, `drive.drive.list`, `drive.drive.member.add`, `drive.drive.member.remove`, `drive.drive.member.update`, `drive.drive.update`, `drive.folder.create` |
| `drive.folder` | `chat.upload.prepare`, `drive.folder.create` |
| `drive.source` | `drive.source.browse`, `drive.source.list`, `drive.source.mount`, `drive.source.unmount` |
| `drive.upload` | `drive.upload.cancel`, `drive.upload.get`, `drive.upload.start` |
| `identity.account` | No production capability |
| `identity.app` | `identity.app.list`, `identity.client.list`, `identity.client.policy` |
| `identity.browser` | `identity.browser.list` |
| `identity.credential` | No production capability |
| `identity.grant` | `identity.app.revoke`, `identity.grant.list`, `identity.grant.revoke` |
| `identity.grant.item` | `identity.app.grant.list`, `identity.app.grant.narrow`, `identity.app.grant.revoke`, `identity.grant.item.list` |
| `identity.serviceaccount` | `identity.serviceaccount.create`, `identity.serviceaccount.list`, `identity.serviceaccount.revoke`, `identity.serviceaccount.rotate`, `identity.serviceaccount.update` |
| `identity.session` | `identity.embed.session.create`, `workspace.embed.issue` |
| `identity.signingkey` | `identity.signingkey.list`, `identity.signingkey.rotate` |
| `identity.ssoapp` | `identity.ssoapp.create`, `identity.ssoapp.list`, `identity.ssoapp.remove`, `identity.ssoapp.rotate`, `identity.ssoapp.update` |
| `knowledge.entity` | `knowledge.entity.get`, `knowledge.entity.related`, `knowledge.entity.search` |
| `knowledge.ontology` | `knowledge.ontology.describe` |
| `knowledge.passage` | `knowledge.passage.get` |
| `knowledge.source` | `knowledge.search` |
| `knowledge.summary` | `knowledge.answer` |
| `localization.catalog` | `localization.catalog.get`, `localization.catalog.list`, `localization.catalog.publish`, `localization.catalog.rollback`, `localization.catalog.texts`, `localization.catalog.validate` |
| `localization.glossary` | `localization.glossary.get`, `localization.glossary.save` |
| `localization.preferences` | `localization.preferences.get`, `localization.preferences.reset`, `localization.preferences.update`, `localization.resolution.explain` |
| `mail.account` | `mail.account.connect`, `mail.account.finish`, `mail.account.imap.add`, `mail.account.imap.connect`, `mail.account.list`, `mail.account.remove`, `mail.account.shared.add`, `mail.admin.account.end` |
| `mail.attachment` | `mail.attachment.get`, `mail.attachment.preview` |
| `mail.binding` | `mail.admin.binding.set` |
| `mail.delivery` | `mail.admin.delivery.search`, `mail.delivery.get` |
| `mail.draft` | `mail.draft.discard`, `mail.draft.get`, `mail.draft.save` |
| `mail.label` | `mail.label.create`, `mail.label.delete`, `mail.label.rename` |
| `mail.message` | `mail.message.forward`, `mail.message.label`, `mail.message.mark`, `mail.message.move`, `mail.message.original.get`, `mail.remote.get` |
| `mail.server` | `mail.admin.connection.test` |
| `mail.thread` | `mail.thread.get` |
| `media.image` | No production capability |
| `media.video` | No production capability |
| `meet.session` | `meet.message.list`, `meet.message.post`, `meet.session.create`, `meet.session.join`, `meet.session.list` |
| `minutes.summary` | No production capability |
| `models.budget` | No production capability |
| `models.connection` | `models.connection.create`, `models.connection.list`, `models.connection.remove`, `models.connection.test`, `models.connection.update` |
| `models.feature` | `models.feature.acknowledge`, `models.feature.disable`, `models.feature.enable`, `models.feature.list`, `models.setup.confirm` |
| `models.model` | `models.model.list`, `models.model.update`, `models.preset.list` |
| `models.policy` | `models.policy.get` |
| `models.preference` | `models.personal.get`, `models.personal.set`, `models.voice.get`, `models.voice.set` |
| `models.usage` | `models.usage.list` |
| `models.use` | `automation.ai.ask`, `automation.ai.classify`, `automation.ai.decide`, `automation.ai.document`, `automation.ai.extract`, `automation.ai.research`, `automation.ai.summarize`, `automation.ai.write`, `automation.flow.draft`, `chat.voice.send`, `copilot.agent.step`, `copilot.agent.wake`, `copilot.run.speak`, `copilot.run.start`, `copilot.skill.draft`, `knowledge.answer`, `knowledge.search`, `models.default.set`, `models.speech.get`, `models.use.list`, `models.use.update`, `models.voice.tidy`, `translation.document.create`, `translation.message.translate` |
| `nextcloud.account` | `nextcloud.account.connect`, `nextcloud.account.disconnect`, `nextcloud.account.get` |
| `notifications.device` | `notifications.device.list`, `notifications.device.register`, `notifications.device.revoke`, `notifications.device.unregister` |
| `notifications.notice` | `notifications.notice.list`, `notifications.notice.send` |
| `notifications.notification` | `chat.notification.get`, `chat.notification.list`, `notifications.notification.count`, `notifications.notification.list`, `notifications.notification.read`, `notifications.notification.remove`, `notifications.notification.test` |
| `notifications.preference` | `notifications.preference.get`, `notifications.preference.update` |
| `office.export` | `office.export.get` |
| `office.worktree` | No production capability |
| `organization.directory` | `organization.people.get`, `organization.people.search`, `organization.people.update` |
| `organization.domain` | `organization.domain.add`, `organization.domain.list`, `organization.domain.remove`, `organization.domain.verify` |
| `organization.group` | `organization.group.add`, `organization.group.admin.add`, `organization.group.admin.groups`, `organization.group.admin.list`, `organization.group.admin.remove`, `organization.group.delete`, `organization.group.list`, `organization.group.members`, `organization.group.remove`, `organization.group.save` |
| `organization.invitation` | `organization.invitation.create`, `organization.invitation.list`, `organization.invitation.revoke` |
| `organization.member` | `drive.admin.owner.transfer`, `organization.member.list`, `organization.member.remove`, `organization.member.update` |
| `outbound.sender` | `outbound.message.test`, `outbound.sender.get` |
| `region.assignment` | `region.assignment.get`, `region.residency.check` |
| `region.migration` | `region.migration.cancel`, `region.migration.execute`, `region.migration.get`, `region.migration.list`, `region.migration.plan` |
| `region.region` | `region.region.list`, `region.region.register`, `region.region.remove` |
| `sites.binding` | `sites.binding.create`, `sites.binding.describe`, `sites.binding.export`, `sites.binding.list`, `sites.binding.mutate`, `sites.binding.query`, `sites.binding.remove`, `sites.binding.try`, `sites.binding.update`, `sites.binding.validate` |
| `sites.home` | `sites.home.audience.set`, `sites.home.check`, `sites.home.designate`, `sites.home.get`, `sites.home.navigation.set`, `sites.home.publishers.set`, `sites.home.settings.get`, `sites.home.update` |
| `sites.proposal` | `sites.proposal.accept`, `sites.proposal.create`, `sites.proposal.list`, `sites.proposal.reject` |
| `test.fixture` | No production capability |
| `todos.todo` | `todos.item.assign`, `todos.item.complete`, `todos.item.confirm`, `todos.item.create`, `todos.item.delete`, `todos.item.dismiss`, `todos.item.get`, `todos.item.list`, `todos.item.reopen`, `todos.item.schedule`, `todos.item.unschedule`, `todos.item.update` |
| `transcription.transcript` | No production capability |
| `translation.preference` | `translation.automatic.set`, `translation.status.get` |
| `workspace.catalog` | `workspace.eventtype.list` |
| `workspace.cluster` | `exchange.collaboration.get`, `workspace.cluster.enable`, `workspace.cluster.get` |
| `workspace.delivery` | `workspace.delivery.list` |
| `workspace.deployment` | `notifications.status.get`, `region.operations.get`, `rtc.deployment.check`, `workspace.status.get` |
| `workspace.event` | `admin.event.list`, `workspace.event.list` |
| `workspace.journal` | `workspace.journal.check` |
| `workspace.module` | `chat.admin.overview.get`, `chat.status.get`, `mail.admin.overview.get`, `mail.status.get`, `rtc.service.get`, `workspace.module.list`, `workspace.module.turn` |
| `workspace.node` | `workspace.cluster.node.remove` |
| `workspace.queue` | `admin.queue.list` |
| `workspace.restore` | `workspace.restore.get`, `workspace.restore.release` |
| `workspace.result` | `workspace.result.continue` |
| `workspace.setting` | `admin.setting.change` |
| `workspace.skill` | `workspace.skills.get`, `workspace.skills.list` |
| `workspace.subscription` | `workspace.subscription.create`, `workspace.subscription.delete`, `workspace.subscription.get`, `workspace.subscription.list`, `workspace.subscription.rotate`, `workspace.subscription.test`, `workspace.subscription.update` |
| `workspace.task` | `admin.task.cancel`, `admin.task.list`, `admin.task.retry`, `office.tool.result`, `workspace.task.cancel`, `workspace.task.get`, `workspace.task.list` |
| `workspace.token` | `workspace.cluster.token.create`, `workspace.cluster.token.list`, `workspace.cluster.token.revoke` |

## Registered kinds

`calendar.calendar`, `calendar.event`, `chat.conversation`, `copilot.agent`, `copilot.session`, `drive.file`, `mail.mailbox`, `meet.meeting`, `organization.organization`, `recording.recording`, `rtc.call`, `sites.site`, `todos.list`.

A registered resolver still needs a verified target from the capability before admission can use it. The vocabulary marks `office.input` as transient. It participates in policy checks and requires no stored grant item.
