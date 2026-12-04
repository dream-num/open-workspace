# Business Plus feature matrix

This baseline compares the fully installed Open Workspace with [Google’s Business edition comparison](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions) and the product help linked in each row. The scope is the Business Plus column, including inherited features. Google lists some features twice under product, security or allowance headings. The product-help section breaks out common workflows in services whose edition entry only names the app.

**Reading the evidence.** A `done` row identifies a registered capability and an exact Playwright scenario for the stated outcome. `partial` records an existing part of the behavior and its outstanding acceptance. `missing` means matching implementation evidence has not been identified in this inventory. A dash marks evidence still to collect. An `out of scope` row needs the owner’s recorded approval and reason. A green evidence check verifies the references. CI runs the scenarios. Product parity requires every row to be done or explicitly excluded.

**Edition boundaries.** Limits and trial terms can change. Follow the linked section for regional availability, promotional access and domain verification. Separately purchased Colab Pro and chat interoperability are listed by Google as add-ons and carry no base-plan entitlement. The comparison lists Voice logging as an audit source. Voice service licensing is separate. Google’s original product names identify the comparison. [The owner measures AI parity by the result a user can obtain with a company-selected model](https://github.com/dream-num/open-workspace/issues/525#issuecomment-7235518878). The Google-specific models, names and allowances below describe vendor differences. Functional outcomes still require evidence.

**Updating a row.** Use the exact scenario from `pnpm exec playwright test --list`, in the form `file.spec.ts :: test title`. Separate capability ids with a comma and a space. Keep the official source and describe any outstanding work. Run `pnpm check` after editing.

<!-- inventory -->

### Apps and services

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Direct messaging and team spaces | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Chat | chat.conversation.create, chat.message.send | chat.spec.ts :: CAT-01 and CAT-21: two members follow a thread live, in order, and a phone's width keeps the timeline's place | partial | Direct messages and spaces work. See individual policy rows below. |
| File storage with browser editors | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Drive / Office | drive.file.list, office.document.create | editors.spec.ts :: edits and restores a spreadsheet with a live formula and custom formatting | partial | Storage and all three editors exist. Individual editor capabilities have separate gaps. |
| Video calls | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Meet / RTC | meet.session.join | meet-media.spec.ts :: two people see and hear each other, share a screen, and devices open only by their own act (RAT-33) | partial | Two people exchange real media. [A private LAN room](https://github.com/dream-num/open-workspace/actions/runs/46243267487) qualified one camera and microphone publisher with 499 receivers on two hosts. On [three private LAN hosts](../../tests/perf/meet-media-room.md#two-simultaneous-camera-publishers), 100 participants received all 198 expected tiles from two simultaneous cameras. Larger galleries remain open. |
| Employee directory administration | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Organization | organization.people.search | people.spec.ts :: the group page finds people as one types, by name and by reading, and names show the person card (PAT-03, PAT-09) | partial | Directory search and membership exist. Complete directory administration remains unqualified. |
| Website authoring and publication | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Sites | sites.project.create, sites.release.publish | sites.spec.ts :: a publisher shares a release with two named viewers and the third stays outside (SAT-18) | partial | Editing, publishing and restricted releases work. Anonymous publication remains open. |
| Personal task management | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | To-dos | todos.item.create, todos.item.schedule | todos.spec.ts :: LAT-01 with a to-do made by hand: confirmed, planned on Thursday, finished in the calendar, done in Tasks, its source one click away | partial | Lists, items and calendar planning exist. Verify starring and assigned-task entry points. |
| Keep notes and checklists | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Keep (BP6) | — | — | missing | The workspace has no Keep module. |
| Collaborative Colab notebooks | [Google](https://knowledge.workspace.google.com/admin/users/access/turn-google-colab-on-or-off-for-users) | Notebook tools | — | — | missing | The owner has not excluded Colab. |
| Private organizational AI assistant | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Copilot / Models | copilot.run.start | — | partial | Model routing exists. Verify provider-specific data protection and access. |
| Company inboxes and calendars | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Mail / Calendar | mail.message.send, calendar.event.create | calendar.spec.ts :: an event is made from the grid, opened, changed and deleted, and the dialog follows Google Calendar's | partial | Both modules exist. Provider and calendar gaps are tracked below. |
| Workspace Studio workflow authoring | [Google](https://workspace.google.com/studio) | Automation | automation.flow.draft | flows-ai.spec.ts :: FAT-02: Ada describes a flow and its flowchart appears: the mail starter, Extract, Add row, a Check if with two paths and a Chat message on one; nothing has run | partial | Visual workflows and AI drafts work. Qualify Studio-equivalent limits and integrations. |
| Group discussion service | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#service-availability) | Organization / Mail | organization.group.list | — | partial | Directory groups exist. Mailing-list and collaborative-inbox acceptance is outstanding. |
| AppSheet Core no-code apps | [Google](https://knowledge.workspace.google.com/admin/appsheet/manage-appsheet-in-your-organization) | App builder (BP10) | — | — | missing | Bases and Flows are foundations. No equivalent app builder is qualified. Core also comes with eligible Starter and Standard subscriptions. |
| Control access to additional Google services | [Google](https://knowledge.workspace.google.com/admin/users/advanced/turn-on-or-off-additional-google-services) | Admin | — | — | missing | Define and test policy for the additional services separately. |
| Create videos in Vids | [Google](https://workspace.google.com/products/vids/) | Media (BP8) | — | — | missing | Qualify a complete video-authoring workflow. |
| Search content across the organization's apps | [Google](https://knowledge.workspace.google.com/cloud-search/what-is-google-cloud-search) | Knowledge | knowledge.search | knowledge-indexing.spec.ts :: KAT-05: an administrator turns off indexing of a space in Admin, and its messages stop being found | partial | Search and indexing exist. Coverage of every included service is outstanding. |
| Vault retention and discovery | [Google](https://support.google.com/vault/answer/2462365) | Vault (BP13) | — | — | missing | Retention, holds, search and exports require a governance workflow. |

### Service capacity and support

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Business tenancy for 1–300 people | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#usage) | Organization | organization.member.list | — | partial | Verify provisioning and operation at 300 seats. |
| Organization storage pool of 5 TB per licensed person | [Google](https://support.google.com/mail/answer/6374270) | Storage (BP17) | — | — | missing | Prove pooling and the 5 TB allocation per licensed seat. |
| Expand the storage pool | [Google](https://knowledge.workspace.google.com/admin/storage/buy-more-google-workspace-storage-for-your-organization) | Storage (BP17) | — | — | missing | Verify how an administrator expands a self-hosted storage pool. |
| Contracted availability of 99.9% | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#usage) | Operations | — | — | missing | Verify the service commitment for a self-hosted deployment. |
| Standard customer support | [Google](https://workspace.google.com/support/) | Operations | — | — | missing | Verify the service commitment for a self-hosted deployment. |

### Clients and access

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Desktop browser compatibility | [Google](https://knowledge.workspace.google.com/admin/support/troubleshooting/supported-browsers-for-google-workspace) | Client platform | — | — | partial | Browser CI exercises Chromium. Verify the other supported browsers. |
| Desktop, phone and tablet access | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#access) | Client platform | — | — | partial | The desktop Help dialog lists the current Office editor’s unavailable phone controls and their reason ([editor guide](../ui/editor.md#on-a-phone)). Native and tablet qualification and the missing mobile SDK controls remain open. |
| Work while disconnected | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#access) | Chat / Office | chat.message.send | chat.spec.ts :: CAT-04: a message written offline is sent once the connection returns, and arrives once | partial | Offline Chat sends are tested. The remaining offline suite needs evidence. |
| Outlook desktop access | [Google](https://support.google.com/a/topic/22447) | Client platform | — | — | missing | Exercise the supported clients end to end. |
| External clients using POP or IMAP | [Google](https://knowledge.workspace.google.com/admin/sync/about-imap-and-pop-clients) | Client platform | — | — | missing | Exercise the supported clients end to end. |

### Moving data into the workspace

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Small-team mail migration below 100 people | [Google](https://knowledge.workspace.google.com/admin/migrate/import-email-with-the-data-import-tool) | Mail | mail.import.create, mail.import.run, mail.import.retry | — | partial | An administrator maps two independent IMAP accounts to two native recipient mailboxes, copies later arrivals separately and repeats with zero new mail. A larger team and an independently operated domain cutover still need qualification. [Native receipts](../../services/mail-import/qualification.test.ts) · [Admin browser flow](../../tests/support/mail-import-browser.ts) |
| Cross-service migration of files, calendars, contacts and mail | [Google](https://knowledge.workspace.google.com/admin/getting-started/migrate-your-organizations-data-to-google-workspace) | Mail / Drive | — | — | missing | Qualify the migration path with representative source data. |
| Import mail from a webmail provider | [Google](https://knowledge.workspace.google.com/admin/migrate/import-email-with-the-data-import-tool) | Mail | mail.account.connect, mail.import.run | mail.spec.ts :: MAT-06, MAT-07, MAT-08: a person adds an IMAP mailbox, Gmail and Microsoft 365 in Web Mail, reconnects one and is refused where Microsoft says so | partial | The native IMAP-to-Stalwart drill checks message bytes, dates, flags and folders after a restart. The hosted Gmail import path still needs a provider account. [Native IMAP drill](../../services/mail-import/qualification.test.ts) |
| Import an Outlook mailbox | [Google](https://knowledge.workspace.google.com/admin/migrate/import-email-with-the-data-import-tool) | Mail | mail.attachment.preview | mail.spec.ts :: MAIL-051, MAIL-040: a document's card from the composer, and an Outlook .msg whose body is only compressed RTF | partial | Web Mail reads an Outlook .msg attachment. Importing a mailbox from an actual Exchange Online tenant still needs qualification. |
| Member-initiated import | [Google](https://knowledge.workspace.google.com/admin/getting-started/have-users-migrate-their-own-data) | Mail / Calendar / Contacts | mail.import.personal.create, mail.import.personal.run, calendar.event.import | — | partial | When allowed, a member copies and erases their own IMAP import in Web Mail. Calendar accepts iCalendar data. Qualify the member's calendar and contacts import journeys to complete the row. [Member browser flow](../../tests/support/personal-mail-import-browser.ts) · [Both database adapters](../../services/mail-import/qualification.test.ts) |
| Import from Exchange | [Google](https://knowledge.workspace.google.com/admin/migrate/about-gwmme) | Mail / Drive | — | — | missing | Qualify the migration path with representative source data. |
| Enterprise-scale migration tooling | [Google](https://support.google.com/workspacemigrate/topic/9225647) | Mail / Drive | — | — | missing | Qualify the migration path with representative source data. |

### Reporting

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Organization trend summary | [Google](https://knowledge.workspace.google.com/admin/reports/reports-overview) | Admin | admin.audit.list | enterprise.spec.ts :: the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV | partial | Searchable audit exists. Qualify this report and its edition-specific scope. |
| Organization-level app adoption | [Google](https://knowledge.workspace.google.com/admin/reports/view-apps-reports-on-your-organization) | Admin | admin.audit.list | enterprise.spec.ts :: the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV | partial | Searchable audit exists. Qualify this report and its edition-specific scope. |
| Activity reports by member or administrator | [Google](https://support.google.com/a/topic/9026833) | Admin | admin.audit.list | enterprise.spec.ts :: the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV | partial | Searchable audit exists. Qualify this report and its edition-specific scope. |
| Hosting emissions report | [Google](https://knowledge.workspace.google.com/admin/reports/view-your-organizations-carbon-footprint-report) | Admin | — | — | missing | Add a report and demonstrate the stated coverage. |
| Search and investigate audit records | [Google](https://knowledge.workspace.google.com/admin/reports/about-the-audit-and-investigation-tool) | Admin | admin.audit.list | enterprise.spec.ts :: the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV | partial | Searchable audit exists. Qualify this report and its edition-specific scope. |
| Insights into sensitive files in Drive | [Google](https://knowledge.workspace.google.com/admin/security/dlp-data-protection-insights-reports) | Drive / Admin | — | — | missing | Qualify the sensitive-file insights report. This is distinct from enforcing DLP rules. |
| Attendance reporting for organizers | [Google](https://support.google.com/meet/answer/10090454) | Meet / RTC | meet.attendance.set, meet.attendance.get, meet.attendance.export | meet-attendance.spec.ts :: the organizer tracks two people in a call and downloads its final attendance | done | The organizer tracks one occurrence and downloads its CSV from Meetings. |

### Account and data protection

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Cloud-service sign-in lifetime | [Google](https://knowledge.workspace.google.com/admin/security/set-session-length-for-google-cloud-services) | Identity / Admin | admin.setting.change, identity.client.policy | session-control.spec.ts :: an administrator makes connected apps sign in again, and an app signed in before is refused until its person does | done | `identity.appSessionMaxHours` (16 hours by default, an hour to 30 days) bounds an app's sign-in from its person's approval through every refresh, on HTTP and MCP. As Google's control covers its cloud console and tools, it holds for apps that hold administration unless `identity.appSessionScope` is `all`; other apps follow the workspace sign-in lifetime. `identity.appSessionTrustedExempt` exempts trusted apps. Google's control also chooses the reauthentication method; here the person signs in as their account requires. |
| Require encrypted connections | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/tls-and-ssl-connections) | Identity / Admin | — | — | missing | Verify the organization-level policy and its enforcement. |
| Require a second authentication factor | [Google](https://knowledge.workspace.google.com/admin/security/protect-your-business-with-2-step-verification) | Identity / Admin | admin.setting.change | sign-in-requirements.spec.ts :: an administrator requires 2-Step Verification of a group, and its member sets it up before anything else | done | `identity.secondStep` is required by the organization or a group (the strictest holds), from a date (`identity.secondStepFrom`), with a new member's enrollment period (`identity.secondStepEnrollmentDays`). A member who owes it reaches only the step that sets it up or gives its code; a passkey satisfies it. Recovery by backup codes and an administrator's `identity.secondstep.reset`, audited. Accounts of the company's provider are the provider's to ask. Google also offers text and phone codes and trusted devices; none is built. |
| Password strength and monitoring | [Google](https://knowledge.workspace.google.com/admin/users/enforce-and-monitor-password-requirements-for-users) | Identity / Admin | admin.setting.change | password-policy.spec.ts :: an administrator raises the least length, a member's short password must change at sign-in, and the report names who does not comply | done | `identity.passwordMinLength` and `identity.passwordMaxLength` (8 to 128, 8 by default as Google's), `identity.passwordStrong` (on, as Google's), `identity.passwordReuse` with `identity.passwordHistory` (24, Microsoft's default), `identity.passwordExpiryDays` and `identity.passwordEnforceNextSignIn`, set by the organization; the strictest of a person's organizations holds. The report lists each member's password against the policy, with the second step and security keys, never a password. Google also sets the policy by organizational unit; not built. |
| Export organizational data | [Google](https://knowledge.workspace.google.com/admin/migrate/export-all-your-organizations-data) | Identity / Admin | — | — | missing | Verify the organization-level policy and its enforcement. |
| Hardware authentication keys | [Google](https://knowledge.workspace.google.com/admin/security/manage-a-users-security-settings#securitykey) | Identity / Admin | admin.setting.change | sign-in-requirements.spec.ts :: a group that must use security keys signs in with one, and a synced passkey or a password is not enough | done | `identity.securityKey` is required by the organization or a group: only a passkey whose authenticator says it cannot be backed up (WebAuthn's BE flag), when it is made and at each sign-in, satisfies it. The workspace takes no attestation, so this is the authenticator's word, not a maker's certificate. The browser scenario plays the key with `tests/support/authenticator.ts`: Chrome's virtual authenticator refuses the IP address the tests run at. |
| Trusted partner domains | [Google](https://knowledge.workspace.google.com/admin/domains/allow-external-sharing-with-only-trusted-domains) | Authorization / Drive | drive.access.grant | — | partial | Group and file grants exist. Trusted-domain policy needs evidence. |
| Drive data exposure reporting | [Google](https://knowledge.workspace.google.com/admin/security/dlp-data-protection-insights-reports) | Drive / Admin | — | — | missing | Qualify the sensitive-file insights report. This is distinct from enforcing DLP rules. |
| Workspace sign-in lifetime | [Google](https://knowledge.workspace.google.com/admin/security/set-session-length-for-google-services) | Identity / Admin | admin.setting.change | session-control.spec.ts :: an administrator shortens the web session and every older session must sign in again | done | `identity.sessionMaxHours` (14 days by default, an hour to 30 days) is set in Admin › Security › Session control and ends an older session at its next call on every device. It is the organization's; Google also sets it by organizational unit and offers a session that never expires. |
| Security posture recommendations | [Google](https://knowledge.workspace.google.com/admin/security/security-advisor-for-data-protection) | Identity / Admin | — | — | missing | Verify the organization-level policy and its enforcement. |

### Investigation

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Security alerts for administrators | [Google](https://knowledge.workspace.google.com/admin/security/about-the-alert-center) | Admin | — | — | missing | Verify the administrator investigation workflow. |
| Search activity logs in the investigation console | [Google](https://knowledge.workspace.google.com/admin/reports/about-the-audit-and-investigation-tool) | Admin | admin.audit.list | enterprise.spec.ts :: the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV | partial | Searchable audit exists. Qualify this report and its edition-specific scope. |

### Data residency

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| One organization-wide at-rest data region | [Google](https://knowledge.workspace.google.com/admin/compliance/choose-a-geographic-location-for-your-data#set_policy) | Region | region.assignment.get | regions.spec.ts :: an administrator sees where the organization's data lives, registers a region, limits where data may go, and a refusal is in the audit log | partial | Region assignment and movement work. Verify at-rest coverage of every included service. |

### Audit event families

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Administrator actions | [Google](https://knowledge.workspace.google.com/admin/reports/admin-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Calendar changes | [Google](https://knowledge.workspace.google.com/admin/reports/calendar-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Chat activity | [Google](https://knowledge.workspace.google.com/admin/reports/chat-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Chrome browser actions | [Google](https://knowledge.workspace.google.com/admin/reports/chrome-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Drive file activity | [Google](https://knowledge.workspace.google.com/admin/reports/drive-log-events) | Admin | admin.audit.list | enterprise.spec.ts :: the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV | partial | The workspace records operations. Compare this event family and its filters. |
| Group administration | [Google](https://knowledge.workspace.google.com/admin/reports/groups-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Keep activity | [Google](https://knowledge.workspace.google.com/admin/reports/keep-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Meet calls | [Google](https://knowledge.workspace.google.com/admin/reports/meet-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Meeting recordings stored in Drive | [Google](https://knowledge.workspace.google.com/admin/reports/meet-recordings-in-drive-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Vault audit activity | [Google](https://knowledge.workspace.google.com/admin/reports/vault-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Administrator access to data | [Google](https://knowledge.workspace.google.com/admin/reports/admin-data-action-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Chrome synchronization | [Google](https://knowledge.workspace.google.com/admin/reports/chrome-sync-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Organization search | [Google](https://knowledge.workspace.google.com/admin/reports/cloud-search-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Address book activity | [Google](https://knowledge.workspace.google.com/admin/reports/contacts-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Context-aware access decisions | [Google](https://knowledge.workspace.google.com/admin/reports/context-aware-access-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Data Studio activity | [Google](https://knowledge.workspace.google.com/admin/reports/data-studio-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Device activity | [Google](https://knowledge.workspace.google.com/admin/reports/device-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Directory synchronization | [Google](https://knowledge.workspace.google.com/admin/reports/directory-sync-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Email activity | [Google](https://knowledge.workspace.google.com/admin/reports/gmail-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Education data transfer (Graduation) | [Google](https://knowledge.workspace.google.com/admin/reports/graduation-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Enterprise group changes | [Google](https://knowledge.workspace.google.com/admin/reports/groups-enterprise-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| LDAP access | [Google](https://knowledge.workspace.google.com/admin/reports/secure-ldap-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| OAuth authorizations | [Google](https://knowledge.workspace.google.com/admin/reports/oauth-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Profile changes | [Google](https://knowledge.workspace.google.com/admin/reports/profile-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Rules execution | [Google](https://knowledge.workspace.google.com/admin/reports/rule-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| SAML sign-in | [Google](https://knowledge.workspace.google.com/admin/reports/saml-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Takeout exports | [Google](https://knowledge.workspace.google.com/admin/reports/takeout-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |
| Task activity | [Google](https://knowledge.workspace.google.com/admin/reports/tasks-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| User sign-in and account changes | [Google](https://knowledge.workspace.google.com/admin/reports/user-log-events) | Admin | admin.audit.list | — | partial | The workspace records operations. Compare this event family and its filters. |
| Voice activity | [Google](https://knowledge.workspace.google.com/admin/reports/voice-log-events) | Admin | — | — | missing | Qualify the event family, filters and visibility in Admin. |

### Device policies

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Mobile screen-lock passcodes | [Google](https://knowledge.workspace.google.com/admin/devices/require-passwords-for-managed-mobile-devices#basic) | Endpoint management (BP14) | — | — | missing | Qualify enforcement on a managed device. |
| Windows login with workspace credentials | [Google](https://knowledge.workspace.google.com/admin/devices/overview-enhanced-desktop-security-for-windows#requirements) | Endpoint management (BP14) | — | — | missing | Qualify enforcement on a managed device. |
| Network policies for ChromeOS and meeting hardware | [Google](https://knowledge.workspace.google.com/admin/devices/set-up-networks-for-managed-devices-wi-fi-ethernet-vpn-cellular#mobile) | Endpoint management (BP14) | — | — | missing | Qualify enforcement on a managed device. |
| Mobile passcode complexity | [Google](https://knowledge.workspace.google.com/admin/devices/require-passwords-for-managed-mobile-devices#advanced) | Endpoint management (BP14) | — | — | missing | Qualify enforcement on a managed device. |
| Managed networks on mobile | [Google](https://knowledge.workspace.google.com/admin/devices/set-up-networks-for-managed-devices-wi-fi-ethernet-vpn-cellular#mobile) | Endpoint management (BP14) | — | — | missing | Qualify enforcement on a managed device. |
| Mobile security restrictions | [Google](https://knowledge.workspace.google.com/admin/devices/apply-universal-settings-for-mobile-devices-and-endpoints#securitysettings) | Endpoint management (BP14) | — | — | missing | Qualify enforcement on a managed device. |
| Android work/personal separation | [Google](https://knowledge.workspace.google.com/admin/devices/apply-settings-for-android-mobile-devices#work) | Endpoint management (BP14) | — | — | missing | Qualify enforcement on a managed device. |

### Fleet operations

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Baseline mobile fleet policies | [Google](https://knowledge.workspace.google.com/admin/devices/set-up-basic-mobile-device-management) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Baseline desktop fleet policies | [Google](https://knowledge.workspace.google.com/admin/devices/overview-manage-users-computers-and-smart-home-devices) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Verify device posture | [Google](https://knowledge.workspace.google.com/admin/devices/turn-endpoint-verification-on-or-off) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Inventory organization-owned endpoints | [Google](https://knowledge.workspace.google.com/admin/devices/add-company-owned-devices-to-the-inventory#requirements) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Administrator-initiated remote sign-out | [Google](https://knowledge.workspace.google.com/admin/devices/sign-a-user-out-of-a-managed-google-account) | Identity / Admin | identity.session.list, identity.session.end | session-control.spec.ts :: an administrator signs a member out of one device and then of the organization | done | An administrator lists the browser sessions of a member that work in the organization and ends one, or signs the member out of the organization with the tokens of their apps, audited. A device is a browser session here; a managed device's own inventory is BP14. |
| Remove the managed account from a phone | [Google](https://knowledge.workspace.google.com/admin/devices/wipe-corporate-data-from-a-device#account-wipe) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Deny a device access | [Google](https://knowledge.workspace.google.com/admin/devices/approve-block-unblock-or-delete-a-managed-device#block) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Desktop Drive synchronization | [Google](https://knowledge.workspace.google.com/admin/devices/use-drive-for-desktop-with-google-endpoint-management) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Advanced mobile administration | [Google](https://knowledge.workspace.google.com/admin/devices/set-up-advanced-mobile-management) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Unattended Android enrollment | [Google](https://knowledge.workspace.google.com/admin/devices/create-custom-zero-touch-configurations-for-android-devices) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Require device approval | [Google](https://knowledge.workspace.google.com/admin/devices/require-admin-approval-for-device-access) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Erase a managed device | [Google](https://knowledge.workspace.google.com/admin/devices/wipe-corporate-data-from-a-device#device-wipe) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Manage Windows devices | [Google](https://knowledge.workspace.google.com/admin/devices/overview-enhanced-desktop-security-for-windows#requirements) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |
| Inventory company Android hardware | [Google](https://knowledge.workspace.google.com/admin/devices/add-company-owned-devices-to-the-inventory#requirements) | Endpoint management (BP14) | — | — | missing | Qualify the action on a managed device. |

### Managed mobile applications

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Distribute private and public Android apps | [Google](https://knowledge.workspace.google.com/admin/devices/manage-mobile-apps-for-your-organization#requirements) | Endpoint management (BP14) | — | — | missing | Verify application deployment or policy on a managed device. |
| Distribute public iOS apps | [Google](https://knowledge.workspace.google.com/admin/devices/manage-mobile-apps-for-your-organization) | Endpoint management (BP14) | — | — | missing | Verify application deployment or policy on a managed device. |
| Manage Android runtime grants | [Google](https://knowledge.workspace.google.com/admin/devices/manage-mobile-apps-for-your-organization#runtime_permissions) | Endpoint management (BP14) | — | — | missing | Verify application deployment or policy on a managed device. |
| Assign mobile applications by audience | [Google](https://knowledge.workspace.google.com/admin/devices/manage-mobile-apps-for-your-organization) | Endpoint management (BP14) | — | — | missing | Verify application deployment or policy on a managed device. |
| Publish internal Android web applications | [Google](https://knowledge.workspace.google.com/admin/devices/publish-private-android-web-apps) | Endpoint management (BP14) | — | — | missing | Verify application deployment or policy on a managed device. |
| Push configuration into managed Android apps | [Google](https://knowledge.workspace.google.com/admin/devices/manage-mobile-apps-for-your-organization#managed_configurations) | Endpoint management (BP14) | — | — | missing | Verify application deployment or policy on a managed device. |

### Device inventory and reporting

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Inspect a phone's basic attributes | [Google](https://knowledge.workspace.google.com/admin/devices/view-mobile-device-details) | Endpoint management (BP14) | — | — | missing | Verify the inventory fields or report on enrolled hardware. |
| Inspect computers and smart devices | [Google](https://knowledge.workspace.google.com/admin/devices/view-computer-and-smart-home-device-details) | Endpoint management (BP14) | — | — | missing | Verify the inventory fields or report on enrolled hardware. |
| Baseline Chrome and mobile inventory reports | [Google](https://knowledge.workspace.google.com/admin/devices/device-reports) | Endpoint management (BP14) | — | — | missing | Verify the inventory fields or report on enrolled hardware. |
| Detailed mobile fleet reports | [Google](https://knowledge.workspace.google.com/admin/devices/view-mobile-device-details#apps) | Endpoint management (BP14) | — | — | missing | Verify the inventory fields or report on enrolled hardware. |
| Device audit trail | [Google](https://knowledge.workspace.google.com/admin/reports/device-log-events) | Endpoint management (BP14) | — | — | missing | Verify the inventory fields or report on enrolled hardware. |

### Directory integrations

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Workspace as a single sign-on identity provider | [Google](https://support.google.com/a/topic/7556794) | Identity | identity.ssoapp.create | — | partial | OIDC relying-party registration exists. Verify SAML and the client catalog. |
| Workspace using the company's identity provider | [Google](https://knowledge.workspace.google.com/admin/apps/about-sso) | Identity | identity.browser.list | accounts.spec.ts :: signs people in through the directory, keeps their files apart and signs them out | partial | External OIDC sign-in works. Qualify supported identity protocols. |
| Over 200 ready-made SAML integrations | [Google](https://support.google.com/a/table/9217027) | Identity | — | — | missing | Qualify the directory integration. |
| Provision accounts across unlimited SAML integrations | [Google](https://knowledge.workspace.google.com/admin/users/advanced/about-automated-user-provisioning) | Identity | — | — | missing | Qualify the directory integration. |
| Encrypted LDAP directory access | [Google](https://knowledge.workspace.google.com/admin/apps/about-the-secure-ldap-service) | Directory (BP15) | — | — | missing | An optional TLS LDAP service with client certificates remains to be qualified. |

### AI features — Gmail

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Mail assistant panel | [Google](https://support.google.com/mail/answer/14355636) | Mail / Copilot | copilot.context.resolve, copilot.run.start, copilot.mail.answer | mail-conversation.spec.ts :: COP-03: summarize only the open mail conversation and review a reply in Drafts | partial | The configured assistant summarizes a selected thread, prepares a reply draft and answers questions about older mail with a link to its source. All Mail is limited to five matches. Mail organization from the panel and meeting-time suggestions remain incomplete. |
| Draft mail from a prompt | [Google](https://support.google.com/mail/answer/13955415) | Mail / AI models | mail.draft.suggest, mail.draft.save | mail-writing.spec.ts :: a writer reviews proposed text for a new email and inserts it without sending | done | A writer types instructions in Compose, reviews the proposed body, and saves it in the mailbox after insertion. Desktop Chrome exercised the installed Qwen text model and a real Stalwart mailbox. The organization chooses its model. |
| Context-sensitive reply proposals | [Google](https://support.google.com/mail/answer/15464729) | Mail / Copilot | mail.thread.get, mail.draft.save | mail-conversation.spec.ts :: COP-03: summarize only the open mail conversation and review a reply in Drafts | partial | A selected thread can supply context for one editable reply draft. Inline reply variants and their quality remain unqualified. |
| Summarize an email conversation | [Google](https://support.google.com/mail/answer/16561387) | Mail / Copilot | copilot.run.start, mail.thread.get | mail-conversation.spec.ts :: COP-03: summarize only the open mail conversation and review a reply in Drafts | partial | Private Qwen summarized an approved Stalwart thread in desktop Web Mail and identified a revised pickup in a longer thread using two source passes and a final selection of checked excerpts. The chronological digest retains the opening and closing passages of every part. The organization’s turn limit determines which complete conversations can be read. Withdrawing shared access during the first part withheld the remainder and the answer. Coverage of details inside each part depends on the model’s evidence selection. [Private desktop scenario](../../tests/verification/mail/README.md). |
| Suggest meeting times in email | [Google](https://support.google.com/mail/answer/13469141#suggest_times_gemini) | Mail / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |
| Salesforce context for email assistance | [Google](https://support.google.com/mail/answer/15976055) | Mail / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |
| Proofread outgoing mail | [Google](https://support.google.com/mail/answer/16887555) | Mail / AI models | mail.draft.proofread | mail-proofreading.spec.ts :: a writer reviews, dismisses and applies corrections to the current draft without sending | done | Desktop Chrome on SQLite and PostgreSQL exercises individual word selection, repeated words in separate paragraphs, punctuation, stale proposals and saving the selected wording. OWS uses the configured writing model and an explicit review. |

### AI features — Calendar

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Calendar assistant for scheduling | [Google](https://support.google.com/calendar/answer/16690875) | Calendar / AI models | calendar.scheduling.suggest | calendar-scheduling.spec.ts :: the Calendar assistant suggests only a common opening and waits for the organizer to save | partial | A configured model suggests a time on a chosen date for two people, respecting both calendars and working hours. Group scheduling, multiple suggestions and rescheduling existing events remain open. |

### AI features — Chat

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Chat assistant panel | [Google](https://support.google.com/chat/answer/15345722) | Chat / Copilot | copilot.context.resolve, copilot.run.start, chat.message.list | chat-assistant.spec.ts :: COP-03: read only the selected Chat and review a personal draft before sending | done | The desktop panel follows the checked Chat conversation or selected thread and inserts a reviewed reply into its author's unsent composer. An organization-selected model provides the answer. |
| Summarize a conversation | [Google](https://support.google.com/chat/answer/12918975) | Chat / Copilot | copilot.run.start, chat.message.list | chat-assistant.spec.ts :: COP-03: read only the selected Chat and review a personal draft before sending | partial | An invited member approved a summary of the open conversation in desktop Chrome on SQLite and PostgreSQL. Private Qwen returned the original plan and its later correction using the readable messages. The [native test](../../tests/verification/chat/private-summary.pw.ts) also checks an unrelated private conversation and the member's unsent draft. Desktop Chrome also verifies an on-demand unread summary from Home on both databases, using a local model stand-in and preserving read markers. Automatic summaries in active spaces remain open. |
| Summarize conversations and attached files together | [Google](https://support.google.com/chat/answer/15345722) | Chat / Copilot | copilot.run.start, chat.message.list, office.doc.read | chat-assistant.spec.ts :: COP-03: read only the selected Chat and review a personal draft before sending | partial | Desktop Chrome combines a selected Chat conversation with readable native Docs and Smart Docs. The API also covers one selected thread, revoked file access, a removed message and unchanged unread positions. Other attachment formats remain open. |
| Translate incoming messages automatically | [Google](https://support.google.com/chat/answer/15711193) | Translation / Chat | translation.automatic.set | chat.spec.ts :: CAT-44 and CAT-45: with automatic translation on, another's message shows in the reader's language; a reader who left it off, the list and the sender see it as written | done | Readers can independently enable automatic translation of incoming messages. |

### AI features — Meet

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Automatically take meeting notes | [Google](https://support.google.com/meet/answer/14754931) | Meet / Minutes | minutes.recording.request, minutes.summary.generate, office.minutes.create, minutes.summary.notify | meeting-organizer-transcript.spec.ts :: RTC-048: an organizer requests private cited notes in a live recording and leaves before filing | partial | The organizer can request private cited notes during an active recording or opt into automatic notes on completed transcripts. The three-account desktop recording scenario covers leaving before filing on both databases. Capture in a meeting without a saved recording remains open. |
| Improve microphone sound, appearance and lighting | [Google](https://support.google.com/meet/answer/14441737) | Meet / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Mark video with a watermark | [Google](https://support.google.com/meet/answer/15481228) | Meet / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Adapt audio across nearby devices | [Google](https://support.google.com/meet/answer/14263133) | Meet / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Create a background from a prompt | [Google](https://support.google.com/meet/answer/13954947) | Meet / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Live interpretation across languages | [Google](https://support.google.com/meet/answer/16221730) | Meet / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Ask about the meeting in progress | [Google](https://support.google.com/meet/answer/16024610) | Meet / Models | — | — | missing | No matching app-specific acceptance evidence identified. |

### AI features — Docs

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Document assistant panel | [Google](https://support.google.com/docs/answer/14206696) | Office / Copilot | copilot.run.start, office.doc.read, office.doc.write | copilot.spec.ts :: Docs answers from an additional Smart Docs source chosen in Drive (COP-03, COP-09) | done | The configured model can read the open native document, summarize a passage, propose and apply a reviewed rewrite, and answer using other native documents the reader chooses in Drive. Source access is checked again before the answer. |
| Draft or revise prose on request | [Google](https://support.google.com/docs/answer/13951448) | Office / Copilot | copilot.run.start, office.doc.read, office.doc.write | copilot.spec.ts :: the Docs rewrite shortcut refuses broader model requests and applies the reviewed words only on a click | done | Desktop authors review and insert a new draft or apply a suggestion to a selected passage. The shortcut gives the configured model only the selected read. A person applies the visible text through the revision-checked write. |
| Create an image in a document | [Google](https://support.google.com/docs/answer/15559738) | Office / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |
| Create audio from a document | [Google](https://support.google.com/docs/answer/16386234) | Office / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |
| Create a document from instructions | [Google](https://support.google.com/docs/answer/15541387) | Office / Copilot | office.doc.draft, office.doc.place | doc-draft.spec.ts :: GEN-AT-06: a Docs author drafts a document from instructions and a source, sees headings and paragraphs before anything changes, and inserts them on a click | done | In the Docs and Smart Docs panel an author describes a document, optionally adds tone guidance and Drive source documents read with their own access, previews the headings and paragraphs before anything changes, and clicks Insert or Replace at the saved revision as one collaborative change restorable via version history. Programs call the same capabilities over HTTP, MCP, the command line and flows; stale revisions, readers, protected documents and agent-review holds are enforced ([both databases](../../apps/api/src/office-doc-drafts.test.ts)). |
| Condense a document | [Google](https://support.google.com/docs/answer/15628121) | Office / Copilot | copilot.run.start, office.doc.read, office.doc.write | doc-inline-summary.spec.ts :: Docs and Smart Docs insert, discard and refresh one reviewed summary paragraph | partial | A configured model summarizes the saved main body. A writer can review, discard, insert and refresh one native paragraph at the cursor in desktop Docs and Smart Docs. Refresh excludes the earlier summary. Multi-tab documents and Google’s in-canvas summary block controls remain outside this acceptance. |

### AI features — Sheets

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Spreadsheet assistant panel | [Google](https://support.google.com/docs/answer/14356410) | Office / Copilot | copilot.run.start, office.sheet.read, office.sheet.write | copilot.spec.ts :: in a sheet Copilot sees the file and the selection, and its reads and writes are shown as they happen (COP-03, COP-09) | partial | The assistant reads a range and writes a working total formula. The explanation and summary shortcuts read only the selected cells or current tab. An incomplete read prompts the reader to choose a smaller range before any cell values reach the model. [Desktop range limits](../../tests/sheet-summary.spec.ts). Chart generation and broader data analysis remain to be qualified. |
| Call a model from a cell | [Google](https://support.google.com/docs/answer/15877199) | Office / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |
| Predict values while filling a range | [Google](https://support.google.com/docs?p=gemini-enhanced-smart-fill) | Office / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |

### AI features — Slides

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Presentation assistant panel | [Google](https://support.google.com/docs/answer/14355071) | Office / Copilot | copilot.run.start, office.slide.read | copilot.spec.ts :: the assistant reads the open slide on demand before answering (COP-03, COP-09) | partial | The assistant reads the open deck to answer a question. The selected-slide shortcut reads only the active slide and its notes by native ID. Generating slides from an in-app prompt remains to be qualified. |
| Create an illustration in a slide | [Google](https://support.google.com/docs/answer/13951829) | Office / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |
| Isolate an image subject | [Google](https://support.google.com/docs/answer/14665097) | Office / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |
| Revise the wording on a slide | [Google](https://support.google.com/docs/answer/16488002) | Office / Copilot | copilot.run.start, office.slide.read, office.slide.change | slide-draft.spec.ts :: GEN-AT-05: a Slides author turns the selected text box into bullet points and inserts them below the original | done | An author reviews wording for the selected title or text box and replaces it at the saved revision, keeping bullet paragraphs, mixed text styles and neighboring content ([title and body](../../tests/slide-title.spec.ts)). **Turn this text box into bullet points** words each paragraph as one bullet and applies them as a bulleted list, and **Insert below** keeps the original and adds the second version as a text box under it ([both databases](../../apps/api/src/office-slide-drafts.test.ts)). |
| Draft or modify individual slides | [Google](https://support.google.com/docs/answer/16961475) | Office / Copilot | office.slide.draft, office.slide.place | slide-draft.spec.ts :: GEN-AT-04: a Slides author drafts a slide, sees it before anything changes, and inserts it after the selected slide | done | In the Slides panel an author describes one slide, new or as a change of the selected slide, optionally from Drive documents read with their own access. The configured model's slide, title, bullets and speaker notes, is shown before anything changes; Replace puts it in place of the selected slide and Insert after it, as one change at the revision it was drafted at. Programs call the same capabilities over HTTP, MCP, the command line and flows; stale revisions, readers and protected presentations are refused with no model call ([both databases](../../apps/api/src/office-slide-drafts.test.ts)). Gemini's images in a slide follow with illustrations (step F). |
| Generate a whole presentation | [Google](https://support.google.com/docs/answer/17111393) | Office / Copilot | office.presentation.outline, office.presentation.generate | presentation-plan.spec.ts :: GEN-AT-02 and GEN-AT-03: a Slides author plans a presentation from instructions and a document, changes the plan and approves it, and every added slide has speaker notes | partial | In the Slides panel an author describes a presentation and may add documents from Drive, each read with their own access; protected files never reach the model. The configured model answers a plan of slides, which the author changes, reorders, adds to, deletes from or has planned again, while going on editing the deck. Approve adds the slides to the open presentation at its saved revision, each with speaker notes. Programs call the same two capabilities over HTTP, MCP, the command line and flows, and an agent's slides go to its worktree where changes need review ([both databases](../../apps/api/src/office-presentation.test.ts)). Remaining: generated slides have no images until illustrations (BP19, step F); Gemini's design themes and clarifying questions are vendor differences. |

### AI features — Vids

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Generate a presenter avatar | [Google](https://support.google.com/docs/answer/16334946) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Synthesize a video scene | [Google](https://support.google.com/docs/answer/16143507) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Start a video from a prompt | [Google](https://support.google.com/docs/answer/15067819) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Generate spoken narration | [Google](https://support.google.com/docs/answer/15070345) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Generate still imagery for a video | [Google](https://support.google.com/docs/answer/16091479) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Compose a soundtrack | [Google](https://support.google.com/docs/answer/16855124) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Make a narrated video from a deck | [Google](https://support.google.com/docs/answer/15577408) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Turn a deck into an avatar-led video | [Google](https://support.google.com/docs/answer/15577408) | Media / Models | — | — | missing | No matching app-specific acceptance evidence identified. |

### AI features — Forms

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Draft a questionnaire | [Google](https://support.google.com/docs/answer/16346789) | Forms / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Analyze submitted form answers | [Google](https://support.google.com/docs/answer/16231981) | Forms / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Suggest new questions | [Google](https://support.google.com/docs/answer/16363314) | Forms / Models | — | — | missing | No matching app-specific acceptance evidence identified. |

### AI features — Drive

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| File assistant panel | [Google](https://support.google.com/drive/answer/14356148) | Drive / Copilot | copilot.run.start, office.doc.read | drive-selected-document.spec.ts :: Drive summarizes one native document and answers questions about the documents selected together | partial | From the file list, a reader can summarize one Doc or Smart Doc or ask about 2 to 20 selected native documents together. Both actions check current permissions. Folders and additional file formats remain open. |
| Ask questions about a PDF | [Google](https://support.google.com/drive/answer/15141241) | Drive / Copilot | — | — | missing | No matching app-specific acceptance evidence identified. |

### AI features — Gemini app

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Produce research reports | [Google](https://support.google.com/gemini/answer/15719111) | Copilot / Models | — | — | missing | No matching app-specific acceptance evidence identified. Google lists 20 reports per day. |
| Reusable specialist assistants (Gems) | [Google](https://support.google.com/gemini/answer/15146780) | Copilot | copilot.agent.get | — | partial | Personal agents and shared skills exist. Qualify reusable assistants with their own instructions. |
| Reusable assistant skills | [Google](https://support.google.com/gemini?p=b_ws_skills) | Copilot | copilot.skill.create, copilot.skill.turnon | skills.spec.ts :: WAT-29: Ada describes a skill, reads the draft, names it and turns it on; @ offers it and the answer names it; off, @ no longer offers it | done | A member creates and activates a reusable skill and uses it from the assistant. |
| Interactive writing and coding canvas | [Google](https://support.google.com/gemini/answer/16047321) | Copilot / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Browser-integrated assistant | [Google](https://support.google.com/chrome/answer/16283624) | Copilot / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Assistant in the no-code app builder | [Google](https://support.google.com/appsheet/answer/14699210) | Copilot / Models | — | — | missing | No matching app-specific acceptance evidence identified. |
| Protected access to the Pro assistant | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini-features) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Pro access to features & models with enterprise-grade security & privacy. |
| Pro assistant rate allowance | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini-features) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 25 prompts per 4 hours. |
| Thinking assistant rate allowance | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini-features) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 300 prompts per day. |
| Access to the Fast model | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini-features) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists General access. |
| Million-token assistant context | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini-features) | Copilot / Models | — | — | missing | No matching app-specific acceptance evidence identified. Google lists 1 million. |
| Daily spoken summaries in the assistant | [Google](https://support.google.com/gemini/answer/16047373) | Copilot / Models | — | — | missing | No matching app-specific acceptance evidence identified. Google lists Up to 20 audio overviews per day. |
| Connect the assistant to workspace applications | [Google](https://support.google.com/gemini/answer/14959807) | Copilot | copilot.context.resolve | — | partial | App context and capabilities exist. Qualify the listed app connections. Google lists General access. |
| Connect GitHub or upload a code folder | [Google](https://support.google.com/gemini/answer/16176929) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists General access. |
| Generate or edit images with the standard image model | [Google](https://support.google.com/gemini/answer/14286560) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 100 images per day. |
| Redo generated images with the premium image model | [Google](https://support.google.com/gemini/answer/14286560#redo_image) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 100 images per day. |
| Schedule assistant actions | [Google](https://support.google.com/gemini/answer/16316416) | Automation / Copilot | automation.schedule.preview | flows.spec.ts :: GAT-16: a flow on a schedule shows its rule and its zone, is turned on from the page, and says when it runs next | partial | Scheduled workflows exist. Qualify personal timed assistant actions and their limit. Google lists Up to 10 active actions at a time. |
| Generate short music tracks | [Google](https://support.google.com/gemini/answer/16901237) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 50 tracks per day. |
| Generate longer music tracks | [Google](https://support.google.com/gemini/answer/16901237) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 20 tracks per day. |
| Create video with the assistant | [Google](https://support.google.com/gemini/answer/16126339) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 3 videos per day using Omni. |
| Create decks with the assistant | [Google](https://support.google.com/gemini/answer/16047321) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Up to 20 presentations per day. |
| Other model-specific tools | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini-features) | Copilot / Models | — | — | missing | Verify the comparable outcome using a company-selected model. Google lists Usage limits subject to the selected model. |

### AI features — Gemini Notebook

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Notebook research service with expanded allowance | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini-features) | Gemini Notebook / Models | — | — | missing | Google lists higher access to its external notebook service. This service is outside the OWS implementation scope. |

### AI allowances — Docs

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Imitate document formatting or writing style | [Google](https://support.google.com/docs/answer/15541879) | Office / Copilot | office.doc.draft, office.doc.place | doc-draft.spec.ts :: GEN-AT-07: with a sample document the proposal keeps the sample's headings in order and leaves the sample unchanged | partial | An author names a readable sample doc or smart doc; `office.doc.draft` follows its heading structure in exact order and its writing tone without modifying the sample, refusing unreadable or protected samples before any model call ([both databases](../../apps/api/src/office-doc-drafts.test.ts)). Remaining: enforce the monthly organization allowance setting (Google lists 30 per month) in BP19 step 6 (GEN-013). |

### AI allowances — Drive

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Spoken summary of a PDF | [Google](https://support.google.com/drive/answer/16685527) | Drive / Copilot | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 20 per day. |
| Organize Drive files with a model | [Google](https://support.google.com/drive/answer/16671865) | Drive / Copilot | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 30 per month. |

### AI allowances — Sheets

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Monthly spreadsheet model calls | [Google](https://support.google.com/docs/answer/15877199) | Office / Copilot | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 5,000 per month. |
| Generate and revise spreadsheets | [Google](https://support.google.com/docs/answer/16959434) | Office / Copilot | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 100 per month. |
| Create a spreadsheet canvas | [Google](https://support.google.com/docs/answer/17035851) | Office / Copilot | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 60 per month. |

### AI allowances — Vids

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Monthly video avatar allowance | [Google](https://support.google.com/docs/answer/16334946) | Media / Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 25 per month. |
| Monthly synthetic video duration | [Google](https://support.google.com/docs/answer/16143507) | Media / Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 500 seconds per month. |
| Monthly short soundtrack allowance | [Google](https://support.google.com/docs/answer/16855124) | Media / Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 50 per month. |
| Monthly full-length soundtrack allowance | [Google](https://support.google.com/docs/answer/16855124) | Media / Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 20 per month. |

### AI allowances — Shared with Slides and Vids

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Shared premium image generation for decks and videos | [Google](https://support.google.com/docs/answer/16443280) | Media / Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists 30 per month. |
| Promotional avatar-led video conversion from slides | [Google](https://support.google.com/docs/answer/15577408) | Media / Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists Promotional access. |

### AI allowances — Gemini app

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Pro model prompt allowance | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#advanced-gemini) | Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists Up to 25 prompts per 4 hours. |
| Thinking model prompt allowance | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#advanced-gemini) | Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists Up to 300 prompts per day. |
| Fast model access | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#advanced-gemini) | Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists General access. |
| Other model-specific allowances | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#advanced-gemini) | Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists Varies by feature. |

### AI allowances — Other core services

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Expanded Notebook allowance | [Google](https://knowledge.workspace.google.com/admin/generative-ai/gemini-notebook/turn-gemini-notebook-on-or-off-for-users) | Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists Higher level access. |

### Mail addresses and distribution

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Mail on a verified company domain | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#addresses) | Mail | mail.status.get | workspace-mail.spec.ts :: Apps › Workspace mail: nothing leaves until a way is chosen, the domain's records are shown, and a failed test says why | partial | Domain records and outbound configuration are presented. Live company mail delivery needs qualification. |
| Alias addresses for a single mailbox | [Google](https://knowledge.workspace.google.com/admin/users/add-or-delete-an-alternate-email-address-email-alias) | Mail | — | — | missing | Qualify address administration and delivery. |
| Mail at secondary company domains | [Google](https://knowledge.workspace.google.com/admin/domains/add-a-user-alias-domain-or-secondary-domain) | Mail | — | — | missing | Qualify address administration and delivery. |
| Administrator-owned email distribution lists | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#addresses) | Organization / Mail | organization.group.members | — | partial | Group membership exists. Email distribution requires delivery evidence. |
| Member-owned email distribution lists | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#addresses) | Organization / Mail | organization.group.admin.add | group-administration.spec.ts :: a delegated group administrator sets member policy within the organization's limits (WAT-25) | partial | Delegated administrators can manage a group. Qualify list mail delivery. |
| Personalized bulk email | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#addresses) | Mail | — | — | missing | Qualify address administration and delivery. |

### Mail capacity

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Mailbox usage charged to the shared 5 TB pool | [Google](https://support.google.com/mail/answer/6374270) | Storage / Mail | — | — | partial | The cross-app pooled storage policy and licensed-seat accounting are outstanding. |
| 25 MB outbound attachments | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#email-usage) | Mail / Storage | — | — | missing | Test the published limit and its boundary. |
| 50 MB inbound attachments | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#email-usage) | Mail / Storage | — | — | missing | Test the published limit and its boundary. |
| Per-message recipient allowance | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#email-usage) | Mail / Storage | — | — | missing | Test the published limit and its boundary. Google lists 2,000 (500 external). |
| Daily distinct recipient allowance | [Google](https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace) | Mail / Storage | — | — | missing | Test the published limit and its boundary. Google lists 3,000 (2,000 external, 500 external for trial accounts). |

### Mail protection

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Filter spam and block infected mail | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#email-security) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Advertising-free mailbox | [Google](https://support.google.com/googlecloud/answer/6056650#ads) | Mail | mail.mailbox.list | mail.spec.ts :: MAT-02, MAT-04, MAT-15: a shared mailbox opened from the avatar menu, replied to as it, searched, and taken away | partial | Web Mail has a working inbox. An ad-free experience has no explicit acceptance test. |
| Organization mail filtering rules | [Google](https://support.google.com/a/topic/9974692) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Retention policy for messages and conversations | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/manage-email-storage-with-auto-delete-settings) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Trusted sender IP ranges | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/allowlists-denylists-and-approved-senders) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Personal sender blocking | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/allowlists-denylists-and-approved-senders) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Mandatory legal signatures in outgoing mail | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/add-a-standard-footer-to-outgoing-emails) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Administrator controls over POP and IMAP access | [Google](https://knowledge.workspace.google.com/admin/sync/turn-pop-and-imap-on-or-off-for-users) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Extra malware and impersonation defenses | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/advanced-phishing-and-malware-protection) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Execute suspect attachments in isolation | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/set-up-rules-to-detect-harmful-attachments) | Mail | — | — | missing | Qualify the policy through the mail provider. |
| Preserve and discover mail and messages with Vault | [Google](https://support.google.com/vault/answer/2462365) | Mail | — | — | missing | Qualify the policy through the mail provider. |

### Mail routing

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Fallback address for unknown recipients | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/email-routing-and-delivery-options-for-google-workspace#catch-all) | Mail | — | — | missing | Demonstrate routing with real delivery. |
| Mixed-provider split and dual delivery | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/email-routing-and-delivery-options-for-google-workspace) | Mail | — | — | missing | Demonstrate routing with real delivery. |
| Accept mail through an incoming gateway | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/set-up-an-inbound-mail-gateway) | Mail | — | — | missing | Demonstrate routing with real delivery. |
| Organization-wide outgoing mail gateway | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/add-an-outbound-gateway-for-outgoing-email) | Mail | mail.status.get | workspace-mail.spec.ts :: Apps › Workspace mail: nothing leaves until a way is chosen, the domain's records are shown, and a failed test says why | partial | Workspace mail offers an outgoing provider. Qualify full routing and delivery for the domain. |
| SMTP relay for alternate sender addresses | [Google](https://knowledge.workspace.google.com/admin/gmail/advanced/allow-per-user-outbound-gateways) | Mail | — | — | missing | Demonstrate routing with real delivery. |
| Poll multiple external POP accounts | [Google](https://support.google.com/mail/answer/21288) | Mail | — | — | missing | Demonstrate routing with real delivery. |

### Drive and editors

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Desktop Drive client | [Google](https://knowledge.workspace.google.com/admin/drive/set-up-drive-for-desktop-for-your-organization) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| Analyze external data with Connected Sheets | [Google](https://knowledge.workspace.google.com/admin/drive/use-connected-sheets-in-your-organization) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| Manage file sharing roles | [Google](https://knowledge.workspace.google.com/admin/drive/manage-external-sharing-for-your-organization) | Drive | drive.access.grant, drive.access.get | sharing.spec.ts :: Ada shares a file and a folder with Grace, who may do what her role says and sees nothing beside them (AT-05, AT-06, AT-07, AT-19) | done | Sharing roles constrain what a second person can read and change. |
| Document proofreading | [Google](https://support.google.com/docs/answer/57859#proofread) | Office / Copilot | copilot.run.start, office.doc.read, office.doc.write | doc-proofreading.spec.ts :: Docs and Smart Docs proofread an editable selection and wait for the author to apply it | partial | Authors review spelling, grammar and punctuation for one saved passage. They can apply or dismiss a correction and see when no change is suggested. Private Qwen corrected independent English grammar and spelling samples and preserved a correct sentence on both databases. Whole-document review, inline underlining and a personal dictionary remain open. |
| Manage shared-drive members, creation and cross-drive moves | [Google](https://knowledge.workspace.google.com/admin/drive/set-up-shared-drives-for-your-organization) | Drive | drive.drive.create, drive.drive.member.add, drive.file.update | team-drives.spec.ts :: a manager moves a folder between shared drives and its contents follow the destination membership (W15) | partial | A manager moves a folder with a nested sheet between two shared drives. The original viewer loses both items and the destination viewer gains both under their new drive owner. The [W15 browser cases](../../tests/team-drives.spec.ts) also cover creation, membership and administrator recovery. An administrator can switch new shared drives off for the organization and restore creation in Admin. Department and group exceptions, and controls for moving personal files into a shared drive, remain open. |
| Administrator control over document creation | [Google](https://knowledge.workspace.google.com/admin/drive/turn-file-creation-and-upload-on-or-off-for-users) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| Detailed Drive activity reports | [Google](https://knowledge.workspace.google.com/admin/reports/drive-log-events) | Drive / Admin | admin.audit.list, admin.audit.export | enterprise.spec.ts :: the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV | partial | File audit filters and export work. Qualify the full event and reporting inventory. |
| Request electronic signatures on documents and PDFs | [Google](https://knowledge.workspace.google.com/admin/drive/turn-esignature-on-or-off-for-users) | Office / Drive (BP11) | — | — | missing | Qualify signer requests, signature fields, signed PDFs and their audit trail. |
| Extract structured fields from smart chips | [Google](https://support.google.com/docs/answer/13524011) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| Run a document approval process | [Google](https://knowledge.workspace.google.com/admin/drive/manage-approvals) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| Attach organization-defined labels and fields | [Google](https://knowledge.workspace.google.com/admin/security/get-started-as-a-classification-labels-admin) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| Organization template gallery | [Google](https://knowledge.workspace.google.com/admin/drive/turn-custom-drive-templates-on-or-off-for-users) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| AI tools alongside files and editors | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#gemini) | Copilot / Office | copilot.context.resolve | — | partial | Copilot resolves app context. Individual editor AI actions need evidence. |
| Detect ransomware activity | [Google](https://knowledge.workspace.google.com/admin/drive/detect-ransomware-and-recover-files-in-drive-for-desktop) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |
| Shared-drive sharing restrictions and quotas | [Google](https://knowledge.workspace.google.com/admin/drive/manage-shared-drives-as-an-admin) | Drive | drive.drive.update | team-drives.spec.ts :: a shared drive retains files when its last manager leaves and an administrator appoints another (W15) | partial | Sharing ceilings exist. Prove quotas and limit handling per shared drive. |
| Default branded documents and themes | [Google](https://knowledge.workspace.google.com/admin/drive/what-are-default-templates-and-themes) | Drive / Office | — | — | missing | Demonstrate the file or editor behavior. |

### Meet

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Meetings lasting up to 24 hours | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#google-meet) | Meet / RTC | meet.session.join | — | partial | Meetings run. A 24-hour session still needs a duration test. |
| 500 interactive meeting participants | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#google-meet) | Meet / RTC | meet.session.join | meet-media.spec.ts :: two people see and hear each other, share a screen, and devices open only by their own act (RAT-33) | partial | Both 5-vCPU Mac runs admitted 500, refused the 501st and recorded all departures. With one Opus publisher and two native workers, [the first run](https://github.com/dream-num/open-workspace/actions/runs/46205413458) delivered fresh decoded audio to 499/499 listeners. [The integration repeat](https://github.com/dream-num/open-workspace/actions/runs/46214735153) reached 253/499 and failed. A separate [private-network rehearsal](https://github.com/dream-num/open-workspace/actions/runs/46215582980/job/141198814528) passed 7/7 receivers across two isolated networks on one VM. On [two physical LAN hosts](https://github.com/dream-num/open-workspace/actions/runs/46227157659), 250 Mac and 249 WSL receivers all received fresh RTP and decoded both tones on their verified native UDP paths. The [normal service camera run](https://github.com/dream-num/open-workspace/actions/runs/46243267487) delivered both decoded audio tones and 61–63 fresh VP8 frames to all 499 receivers during 5.151 seconds. The 501st person was refused and all 500 left. Two simultaneous cameras passed at 100 people on three hosts and at [150 people on two hosts](https://github.com/dream-num/open-workspace/actions/runs/46288116182/job/141425298740), with 298/298 tiles decoding fresh frames across four workers. The 500-person two-camera and WAN profiles remain open. [Measurements](../../tests/perf/meet-media-room.md) |
| Invite people from another organization | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#google-meet) | Meet | rtc.participant.admit | meet.spec.ts :: a guest asks to enter a later occurrence and sees only that call's messages | partial | Guest admission exists. Qualify the complete external attendee flow. |
| Protected meeting admission and media | [Google](https://knowledge.workspace.google.com/admin/meet/google-meet-security-and-privacy-for-it-admins) | Meet / RTC | rtc.participant.restrict | meet-media.spec.ts :: what a host stopped is silent for everyone, comes back only by the person's own act, and a forged unmute is refused (RAT-07) | partial | Permission checks and media restrictions are covered. Security acceptance is broader. |
| Present a screen in a call | [Google](https://support.google.com/a/users/answer/9848723) | Meet / RTC | rtc.call.join | meet-media.spec.ts :: two people see and hear each other, share a screen, and devices open only by their own act (RAT-33) | done | Two members see the offered screen after the presenter selects it. [Passing real-media run](https://github.com/dream-num/open-workspace/actions/runs/46116035556/job/140890761705). |
| Native Android and iOS calls | [Google](https://support.google.com/a/users/answer/7334174#meet) | Meet / RTC | rtc.call.join | meet-media.spec.ts :: a phone joins with its camera, turns to the other one, is turned, and comes back from the background as the same participant (RAT-34) | partial | The mobile browser joins. Native iOS and Android have separate acceptance. |
| Telephone dial-in from supported countries | [Google](https://support.google.com/a/users/answer/9846752) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Signal a raised hand | [Google](https://support.google.com/meet/answer/10159750) | RTC / Meet | rtc.participant.hand, rtc.hand.lower | meet-hands.spec.ts :: people see the raised-hand queue and the host lowers one hand or the observed queue | partial | A participant raises or lowers their hand. Everyone sees the ordered queue. A host or co-host can lower one or a selected set. Both database adapters and desktop Chrome are covered. Automatic lowering after speaking and camera gestures remain open. |
| Meeting emoji reactions | [Google](https://support.google.com/meet/answer/13151720) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Distribute meeting video over an enterprise CDN | [Google](https://knowledge.workspace.google.com/admin/meet/overview-hosting-large-live-streams) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Schedule Meet through Outlook | [Google](https://support.google.com/meet/answer/9050245) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Raise a hand from room equipment | [Google](https://support.google.com/meethardware/answer/11227928) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Programmatic access to meeting media | [Google](https://knowledge.workspace.google.com/admin/meet/control-media-api-access-in-google-meet) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Suppress microphone noise | [Google](https://support.google.com/meet/answer/9919960) | Meet / RTC | — | meet-noise.spec.ts :: a person chooses local microphone noise cancellation before and during a meeting | partial | Chrome reports the selected processing on the captured audio track in the lobby and on the same muted producer during the call. This is local to the microphone. Physical-device acoustic performance is unmeasured. |
| Split attendees into smaller rooms | [Google](https://support.google.com/a/users/answer/10291263) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Keep recordings in Drive | [Google](https://support.google.com/a/users/answer/9846751) | Recording / Drive | recording.recording.start, recording.recording.get | meeting-organizer-transcript.spec.ts :: RTC-040 and RTC-048: a co-host admission starts recording and only the organizer receives the cited Smart Doc | done | A desktop Chrome meeting with the native media service and packaged recorder files playable audio in the organizer’s Drive. The organizer and both invited co-hosts reopened the file on SQLite and PostgreSQL. |
| Vote in meeting polls | [Google](https://support.google.com/a/users/answer/10296268) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Moderate meeting questions and answers | [Google](https://support.google.com/a/users/answer/10290958) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Delegate hosting to another participant | [Google](https://support.google.com/meet/answer/10885841) | Meet / RTC | rtc.call.end | meet.spec.ts :: a member leaves a meeting for themselves and a co-host can end it for everyone | partial | Co-hosts can end sessions. Verify assignment and all delegated controls. |
| Present a slide deck with in-call controls | [Google](https://support.google.com/a/users/answer/11414989) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| File meeting transcripts in Drive | [Google](https://knowledge.workspace.google.com/admin/meet/turn-meeting-transcription-on-or-off) | Meet / RTC | transcription.transcript.find, transcription.transcript.get | meeting-organizer-transcript.spec.ts :: RTC-040 and RTC-048: a co-host admission starts recording and only the organizer receives the cited Smart Doc | partial | The organizer opens the private transcript from the filed recording in Drive. A separately filed transcript document remains open. |
| Choose recording quality for shared screens | [Google](https://knowledge.workspace.google.com/admin/meet/turn-meet-recording-on-or-off-for-your-organization#Quality-for-screen-shares) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Admit participants from a waiting room | [Google](https://knowledge.workspace.google.com/admin/meet/manage-waiting-room-settings-for-your-users) | Meet / RTC | rtc.participant.admit | meet.spec.ts :: a guest asks to enter a later occurrence and sees only that call's messages | partial | A guest asks to join and is admitted. Qualify configurable waiting rooms. |
| In-call AI assistance | [Google](https://support.google.com/meet/topic/14073938) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |
| Attendance report starting at two attendees | [Google](https://knowledge.workspace.google.com/admin/meet/let-organizers-get-reports-on-meeting-attendance-and-live-stream-views) | Meet / RTC | meet.attendance.get, meet.attendance.export | meet-attendance.spec.ts :: the organizer tracks two people in a call and downloads its final attendance | done | A finished occurrence needs two distinct people present while tracking was enabled. Simultaneous devices count once. |
| Automatically capture recordings, transcripts and notes | [Google](https://knowledge.workspace.google.com/admin/meet/choose-automatic-meeting-artifact-settings-for-your-organization) | Recording / Meet / Minutes | recording.recording.start, transcription.transcript.find, minutes.summary.get, office.minutes.create | meeting-organizer-transcript.spec.ts :: RTC-040 and RTC-048: a co-host admission starts recording and only the organizer receives the cited Smart Doc | partial | When both policies are enabled, host admission starts capture and the organizer receives a private transcript and cited Smart Doc. Host-specific defaults for a planned meeting and department policies remain open. |
| Translate spoken meeting audio | [Google](https://knowledge.workspace.google.com/admin/meet/turn-speech-translation-on-or-off-for-meet) | Meet / RTC | — | — | missing | Verify the behavior in a meeting. |

### Chat

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Set history on individual conversations | [Google](https://knowledge.workspace.google.com/admin/chat/turn-chat-history-on-or-off-for-an-organization) | Chat | — | — | missing | Verify the conversation or administrator behavior. |
| Direct and group messages with external people | [Google](https://knowledge.workspace.google.com/admin/chat/chatting-with-external-users) | Chat | chat.conversation.update | chat.spec.ts :: CAT-26 and CAT-30 to CAT-33: guests in a space that allows them, what they may not do, and guests turned off | partial | Guest space policy is exercised. Qualify external accounts and controls at the stated scope. |
| Organization policy for external messaging | [Google](https://knowledge.workspace.google.com/admin/chat/chatting-with-external-users) | Chat | chat.conversation.update | chat.spec.ts :: CAT-26 and CAT-30 to CAT-33: guests in a space that allows them, what they may not do, and guests turned off | partial | Guest space policy is exercised. Qualify external accounts and controls at the stated scope. |
| Control third-party Chat applications | [Google](https://knowledge.workspace.google.com/admin/chat/allow-users-to-install-chat-apps) | Chat / Identity | identity.platform.installation.list | — | partial | Platform installations exist. Qualify per-app Chat access controls. |
| Find and join searchable spaces | [Google](https://support.google.com/a/users/answer/11219858#discoverablespaces) | Chat | chat.conversation.browse, chat.conversation.join | — | partial | Conversation browsing and joining exist. Qualify discoverability and audience rules. |
| Organization defaults for space history | [Google](https://knowledge.workspace.google.com/admin/chat/set-a-space-history-option-for-users) | Chat | — | — | missing | Verify the conversation or administrator behavior. |
| Accept invitations automatically | [Google](https://knowledge.workspace.google.com/admin/chat/automatically-accept-chat-invitations) | Chat | — | — | missing | Verify the conversation or administrator behavior. |
| Allow or block spaces with external members | [Google](https://knowledge.workspace.google.com/admin/chat/control-external-chat-and-spaces-chat-options#externalspaces) | Chat | chat.conversation.update | chat.spec.ts :: CAT-26 and CAT-30 to CAT-33: guests in a space that allows them, what they may not do, and guests turned off | partial | Guest space policy is exercised. Qualify external accounts and controls at the stated scope. |
| Assistant inside Chat | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#ai-chat) | Chat / Copilot | translation.automatic.set | chat.spec.ts :: CAT-44 and CAT-45: with automatic translation on, another's message shows in the reader's language; a reader who left it off, the list and the sender see it as written | partial | Chat translates incoming messages. Other assistant functions need separate evidence. |
| Limit file sharing in conversations | [Google](https://knowledge.workspace.google.com/admin/chat/control-file-sharing-in-chat) | Chat / Drive | chat.file.grant | chat.spec.ts :: CAT-15 to CAT-18: a card is restricted to who may open it, granted to the conversation, uploaded into Drive, and taken away | partial | The sender can grant and revoke access to a file shared into a room. Verify organization-level controls. |
| Expire organization messages automatically | [Google](https://knowledge.workspace.google.com/admin/chat/automatically-delete-chat-messages-for-your-organization) | Chat | — | — | missing | Verify the conversation or administrator behavior. |

### Groups

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Mail distribution groups | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#groups) | Organization / Mail | organization.group.members | people.spec.ts :: a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11) | partial | Directory groups exist. Qualify the listed group workflow. |
| Invite groups to events and share files with them | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#groups) | Organization / Mail | organization.group.members | people.spec.ts :: a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11) | partial | Directory groups exist. Qualify the listed group workflow. |
| Team inboxes with moderated discussions | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#groups) | Organization / Mail | organization.group.members | people.spec.ts :: a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11) | partial | Directory groups exist. Qualify the listed group workflow. |
| Members administer their own groups | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#groups) | Organization / Mail | organization.group.members | people.spec.ts :: a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11) | partial | Directory groups exist. Qualify the listed group workflow. |
| Apply policies to configuration groups | [Google](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions#groups) | Organization / Mail | organization.group.members | people.spec.ts :: a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11) | partial | Directory groups exist. Qualify the listed group workflow. |
| Expand nested groups' membership | [Google](https://knowledge.workspace.google.com/admin/groups/view-a-groups-members#view_nested) | Organization / Mail | organization.group.members | people.spec.ts :: a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11) | partial | Directory groups exist. Qualify the listed group workflow. |
| Inspect group membership | [Google](https://knowledge.workspace.google.com/admin/groups/track-group-information-in-the-groups-list#Inspect_Group_Membership) | Organization | organization.group.members | people.spec.ts :: a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11) | done | Authorized readers can see group members in the directory card. |
| Preset sharing audiences | [Google](https://knowledge.workspace.google.com/admin/groups/about-target-audiences) | Organization / Mail | — | — | missing | Qualify group administration and the consuming application. |

### Calendar

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Shared team calendars | [Google](https://knowledge.workspace.google.com/admin/calendar/create-and-share-a-group-calendar) | Calendar | calendar.calendar.create, calendar.access.share | calendar.spec.ts :: a calendar shared for free and busy only shows when its owner is busy, never what with (AT-36) | partial | Calendars support sharing, including free/busy access. Qualify full team scheduling. |
| Attach an online meeting to a calendar event | [Google](https://knowledge.workspace.google.com/admin/calendar/control-video-conferencing-for-google-calendar-events-for-admins) | Calendar / Meet | calendar.event.create, meet.meeting.create | recording-drive.spec.ts :: a recording started while its meeting's Calendar event is on is attached to the event, and its guest opens it from there (R5) | partial | Meeting and calendar records can be linked. Qualify the event creation flow. |
| Automatically populate a calendar with events | [Google](https://knowledge.workspace.google.com/admin/calendar/automatically-add-events-to-calendars) | Calendar | — | — | missing | Qualify the calendar feature end to end. |
| Reserve rooms and equipment | [Google](https://knowledge.workspace.google.com/admin/calendar/create-buildings-features-and-calendar-resources) | Calendar | — | — | missing | Qualify the calendar feature end to end. |
| Exchange calendar synchronization | [Google](https://support.google.com/a/topic/2798684) | Calendar | — | — | missing | Qualify the calendar feature end to end. |
| Public appointment booking pages | [Google](https://support.google.com/calendar/answer/11608416) | Calendar | calendar.appointment.publish | calendar-booking.spec.ts :: BP2: a guest books a published time, receives its email and can cancel from the private link | done | The organizer publishes local hours. A guest books without an account, and receives one confirmation with the event's Meet and their own cancellation link in a separate Stalwart mailbox. The organizer and guest browser workflows pass on SQLite and PostgreSQL. |
| Share one's work location | [Google](https://knowledge.workspace.google.com/admin/calendar/turn-working-location-on-or-off-for-users) | Calendar | — | — | missing | Qualify the calendar feature end to end. |
| Personal time-allocation insights | [Google](https://knowledge.workspace.google.com/admin/calendar/turn-time-insights-on-or-off-for-users) | Calendar | — | — | missing | Qualify the calendar feature end to end. |

### AI allowances — Meet

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Promotional access to translated meeting speech | [Google](https://support.google.com/meet/answer/16221730) | Meet / Models | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists Promotional access. |

### AI allowances — Slides

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Promotional presentation generation | [Google](https://support.google.com/docs/answer/17111393) | Office / Copilot | — | — | missing | Qualify the behavior and allowance with the configured provider. Google lists Promotional access until December 1, 2026. |

### AI allowances — Workspace Studio

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Promotional AI workflow generation | [Google](https://support.google.com/workspace-studio/answer/16444479) | Automation | automation.flow.draft | flows-ai.spec.ts :: FAT-02: Ada describes a flow and its flowchart appears: the mail starter, Extract, Add row, a Check if with two paths and a Chat message on one; nothing has run | partial | The workspace can draft a flow from a prompt. Qualify the edition-specific allowance. Google lists Promotional access. |

### Product workflows

| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |
| --- | --- | --- | --- | --- | --- | --- |
| Form authoring and response collection | [Google](https://support.google.com/docs/answer/6281888) | Forms (BP4) | — | — | missing | Qualify creating, publishing and answering a form. |
| Questions with a file upload into Drive | [Google](https://support.google.com/docs/answer/7322334) | Forms / Drive | — | — | missing | Qualify file collection with respondent permissions. |
| Sections selected from an answer | [Google](https://support.google.com/docs/answer/141062) | Forms (BP4) | — | — | missing | Qualify branching and submission on each path. |
| Score responses against a quiz answer key | [Google](https://support.google.com/docs/answer/7032287) | Forms (BP4) | — | — | missing | Qualify scoring and returning results. |
| Send responses into a spreadsheet | [Google](https://support.google.com/docs/answer/2917686) | Forms / Office | — | — | missing | Qualify linked response rows. |
| Edit and organize personal notes and checklists | [Google](https://support.google.com/keep/answer/2888240) | Keep (BP6) | — | — | missing | Qualify note creation, retrieval and list editing. |
| Share a note with collaborators | [Google](https://support.google.com/keep/answer/6101196) | Keep (BP6) | — | — | missing | Qualify sharing and revocation. |
| Turn a note into a document | [Google](https://support.google.com/keep/answer/6320648) | Keep / Office | — | — | missing | Qualify conversion with the note content preserved. |
| Open Tasks alongside another app | [Google](https://support.google.com/tasks/answer/106237) | To-dos / Client platform | — | — | missing | Qualify side-panel access in each supported app. |
| Make and organize personal task lists | [Google](https://support.google.com/tasks/answer/7675771) | To-dos | todos.list.create | — | partial | The capability exists. Qualify list management in the browser. |
| Create and finish a personal task | [Google](https://support.google.com/tasks/answer/7675838) | To-dos | todos.item.create, todos.item.complete | todos.spec.ts :: LAT-01 with a to-do made by hand: confirmed, planned on Thursday, finished in the calendar, done in Tasks, its source one click away | done | A member creates a task, schedules it and completes it. |
| Choose external appointment times | [Google](https://support.google.com/calendar/answer/10729749) | Calendar (BP2) | calendar.appointment.available, calendar.appointment.reserve | calendar-booking.spec.ts :: BP2: a guest books a published time, receives its email and can cancel from the private link | done | A guest or a page-scoped program can select and reserve the published time. The receipt contains the title and interval. The separate recipient mailbox receives the Meet and its private cancellation link. |
| Limit bookable slots and reserve buffer time | [Google](https://support.google.com/calendar/answer/11423292) | Calendar (BP2) | calendar.appointment.update | calendar-booking.spec.ts :: BP2: a guest books a published time, receives its email and can cancel from the private link | done | After a confirmed booking, the guest sees the adjacent slot disappear when the organizer adds a buffer. The minimum lead, maximum advance and daily cap each remove the expected slots. Cancelling restores availability. |
| Request and complete signatures on a final PDF | [Google](https://support.google.com/docs/answer/12315692) | Office / Drive (BP11) | — | — | missing | Qualify signer access, the completed document and the audit trail. |
| Research notebook with selected sources | [Google](https://support.google.com/gemininotebook/answer/16206563) | Knowledge / Copilot (BP9) | knowledge.search, knowledge.answer | — | partial | Search and sourced answers exist. Notebook-scoped workflows need acceptance. |
| Build and deploy no-code apps with the Core plan | [Google](https://support.google.com/appsheet/answer/10105400) | App builder (BP10) | — | — | missing | Qualify views, access, actions and automatic workflows as one app. |
| Retain data under default and custom rules | [Google](https://knowledge.workspace.google.com/vault/getting-started/vault-overview) | Vault (BP13) | — | — | missing | Verify retained content survives ordinary deletion. |
| Hold data for a legal matter | [Google](https://knowledge.workspace.google.com/vault/getting-started/vault-overview) | Vault (BP13) | — | — | missing | Verify a hold takes precedence over ordinary retention. |
| Search retained evidence by matter | [Google](https://knowledge.workspace.google.com/vault/getting-started/vault-overview) | Vault (BP13) | — | — | missing | Qualify each supported data source and the matter permissions. |
| Export evidence from a matter | [Google](https://knowledge.workspace.google.com/vault/getting-started/vault-overview) | Vault (BP13) | — | — | missing | Verify the export and its audit trail. |

<!-- end inventory -->
