import { expect, test } from "@playwright/test";
import { cell, SERVER, saved, downloadSnapshot, firstSheet, startEmpty } from "./support/workspace";

// What a program can do: the MCP endpoint and the tools of the modules.
test.beforeEach(startEmpty);

test("tells who is asking and serves its modules' tools to MCP clients", async ({ request }) => {
  const session = await request.get("/workspace-api/session").then((response) => response.json());
  // A local workspace has no accounts: one person who may do everything, and nothing to sign in with.
  expect(session.principal).toMatchObject({ user: { id: "local-user" }, kind: "person", scopes: ["read", "write", "admin"] });
  expect(session.methods).toEqual([{ id: "local", kind: "local", name: "Local workspace" }]);

  // The interface describes itself from the schemas of its routes.
  const described = await request.get("/workspace-api/openapi.json").then((response) => response.json());
  expect(Object.keys(described.paths)).toEqual(expect.arrayContaining(["/workspace-api/server", "/workspace-api/cover/{unit}", "/workspace-api/mcp"]));

  // MCP clients talk to the server itself: the endpoint answers only requests addressed to this machine.
  // Every toolset, so that the list is every tool (the address without it lists the core ones, AGF-017).
  const endpoint = `${SERVER}/workspace-api/mcp?toolsets=all`;
  const call = async (method: string, params: object) => (await request.post(endpoint, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method, params },
  })).json();
  const hello = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  expect(hello.result.capabilities.tools).toBeTruthy();
  const status = await call("tools/call", { name: "workspace_status_get", arguments: {} });
  const modules = JSON.parse(status.result.content[0].text).modules;
  // Conversions are checked against Drive's settings, so Drive starts first.
  // Chat runs out of the box with its built-in stateless workspace database backend.
  // Localization starts first: the organization module reads people's time zones from it (PE1).
  // Chat looks up the connectors it may offer when it uses them, so it waits neither for Automation nor for the
  // Copilot that Automation hands a mentioned tool to: Copilot starts after it (AP6, decided on #454).
  expect(Object.keys(modules)).toEqual(["localization", "files", "exchange", "covers", "workbench", "mail", "chat", "recording", "transcription", "minutes", "sites", "forms", "copilot", "agui", "a2a"]);
  // A stored file cover is readable without a renderer. Drawing a page needs a ready renderer.
  // The list comes in pages of 50 in the order of the names; a client follows nextCursor to the end.
  const tools: { name: string; inputSchema: object }[] = [];
  let cursor: string | undefined;
  do {
    const listed = await call("tools/list", cursor ? { cursor } : {});
    tools.push(...listed.result.tools);
    cursor = listed.result.nextCursor;
  } while (cursor);
  for (const { name, inputSchema } of tools) {
    for (const keyword of ["oneOf", "anyOf", "allOf"]) {
      expect(inputSchema, `${name} exposes a top-level ${keyword}`).not.toHaveProperty(keyword);
    }
  }
  expect(tools.map((tool) => tool.name)).toEqual(["workspace_status_get", "workspace_module_list", "workspace_eventtype_list", "workspace_task_get", "workspace_task_list", "workspace_task_cancel",
    // Requests are the host's too (AP3): a program follows and takes back what it asked; deciding is the signed-in person's.
    "workspace_request_list", "workspace_request_get", "workspace_request_cancel",
    // Drive starts after the authorization service it asks, which starts after the organization it reads; covers after Drive.
    "organization_welcome_get", "organization_invitation_arrival", "organization_invitation_enter", "organization_organization_get", "organization_member_list", "organization_group_list", "organization_group_members",
    "organization_group_creation", "organization_group_create", "organization_group_browse", "organization_group_get",
    "organization_group_settings_update", "organization_group_preference_update",
    "organization_group_member_add", "organization_group_member_remove", "organization_group_member_role_set", "organization_group_members_expanded",
    "organization_group_join", "organization_group_leave", "organization_group_joinrequest_list", "organization_group_joinrequest_decide",
    "organization_group_topic_list", "organization_group_topic_get", "organization_group_topic_create", "organization_group_post_create",
    "organization_group_moderation_decide", "organization_group_topic_manage", "organization_group_recipients", "organization_audience_list",
    "organization_department_list", "organization_department_get", "organization_department_members", "organization_directory_export", "organization_orgchart_get", "organization_adminscope_list",
    // BP57B: functional organization roles lookup and department-inherited holder resolution.
    "organization_role_list", "organization_role_get", "organization_role_resolve",
    // BP38: licensed seat capacity overview and employee directory administration reads & profile updates.
    "organization_seats_get", "organization_directory_settings_get", "organization_directory_attribute_list", "organization_directory_profile_update",
    // The directory every app finds people in, under who may find whom (PE1); its fixture stands for the places guests share.
    "organization_people_search", "organization_people_get", "organization_people_update", "directoryfixture_place_share", "directoryfixture_agent_add",
    // Protected places the caller manages (EN2) and module resource-role mappings (BP57 Step D).
    "authorization_protection_list", "authorization_resourceroles_list",
    "drive_file_list", "drive_file_search", "drive_file_read", "drive_folder_create", "drive_file_update", "drive_file_trash", "drive_file_restore", "drive_file_copy",
    // Personal samples can be read and withdrawn. Creating them follows the administration channel policy.
    "drive_samples_get", "drive_samples_remove",
    // A move's files checked against its source (EN1).
    "drive_move_verify",
    // A person's unsaved changes kept beside a file after a conflict or a failed save (EN1).
    "drive_draft_keep", "drive_draft_list", "drive_draft_get", "drive_draft_discard", "drive_draft_copy",
    // Files sent in parts (K4): the bytes themselves go over HTTP.
    "drive_upload_start", "drive_upload_get", "drive_upload_cancel",
    // The parts a file owns beside its content (OD1): listed, read and added.
    "drive_file_part_list", "drive_file_part_get", "drive_file_part_put", "drive_file_part_fromimage",
    // What only older versions of a file use, and freeing it by its owner's or a manager's choice (OD2).
    "drive_file_space_get", "drive_file_space_free",
    // Personal pooled storage summary and effective quota (BP26).
    "drive_storage_summary",
    // Effective document creation policy and organization classification labels (BP30).
    "drive_policy_creation_get", "drive_label_definition_list", "drive_file_label_list", "drive_file_label_set", "drive_file_label_remove",
    // BP32: PDF text read, AI organize apply, batch move, shared-drive storage and policy.
    "drive_archive_read", "drive_image_read", "drive_pdf_read", "drive_ai_organize_apply", "drive_file_move_batch", "drive_drive_storage_get", "drive_policy_shareddrive_get",
    // BP55 Step 1: Drive file approvals, audited file locking/unlocking, version history stamps, and effective approval policy.
    "drive_approval_request", "drive_approval_list", "drive_approval_get", "drive_approval_decide", "drive_approval_cancel",
    "drive_file_lock", "drive_file_unlock", "drive_file_versions", "drive_policy_approvals_get",
    // Files kept at an outside source are browsed and mounted through Drive; connecting an account there is a person's (W11).
    "drive_source_list", "drive_source_browse", "drive_source_mount", "drive_source_unmount", "nextcloud_account_get",
    "drive_drive_list", "drive_drive_get", "drive_drive_create", "drive_drive_update", "drive_drive_delete",
    "drive_drive_governance_get", "drive_drive_governance_update",
    "drive_publish_request", "drive_publish_list", "drive_publish_get",
    "drive_drive_member_add", "drive_drive_member_update", "drive_drive_member_remove", "drive_drive_serviceaccount_list",
    "drive_file_access_check", "drive_file_sent_list",
    "drive_access_get", "drive_access_explain", "drive_access_request", "office_file_cover", ...modules.covers.ready ? ["office_page_render"] : [],
    "office_tool_submit", "office_tool_result", "office_document_create", "office_sheet_read", "office_sheet_write", "office_sheet_reshape",
    "office_sheet_cell_get", "office_sheet_cell_set", "office_doc_read", "office_mention_list", "office_mention_create", "office_mention_preference_get", "office_mention_preference_set", "office_doc_write", "office_doc_place", "office_doc_image_place",
    // The comments of every kind of document, with the people they mention (MN3).
    "office_comment_list", "office_comment_add", "office_comment_reply", "office_comment_resolve", "office_comment_edit", "office_comment_delete", "office_comment_reaction_set",
    "office_part_explain", "office_part_grant", "office_part_list", "office_part_protect", "office_part_request", "office_part_revoke", "office_part_unprotect", "office_part_update",
    // What keeps its place in a sheet, for whatever binds to it (S2), and a record worked out unsaved (S3).
    "office_range_list", "office_range_read", "office_range_append", "office_range_try", "office_range_name", "office_range_remove",
    "office_slide_read", "office_slide_add", "office_slide_place", "office_slide_image_place", "office_slide_change", "office_base_read", "office_base_write", "office_base_reshape",
    "office_board_read", "office_board_add", "office_board_change", "office_document_export", "office_doc_spoken_get",
    // A document's own locale, CSV imported with a preview, and what an export was made with (G6).
    "office_document_locale_get", "office_document_locale_update", "office_sheet_import_preview", "office_sheet_import", "office_export_get",
    // A document's "Agent changes need review" setting (AP5). The worktrees' tools are found only where the organization offers worktrees.
    "office_review_get", "office_review_update", "office_minutes_create",
    // Default branded documents and organization template gallery (BP30) + ADR 0117 read-only historical version snapshot viewer.
    "office_branding_defaults_get", "office_template_builtin_hidden", "office_template_org_cover", "office_template_org_list", "office_template_org_use",
    "office_version_current", "office_version_snapshot",
    // Organization interface pack and personal appearance preferences (U8).
    "admin_appearance_get", "admin_appearance_update",
    "admin_brand_color_check", "admin_brand_get",
    // Member self-service Takeout exports (BP37; gated by admin.memberTakeoutAllowed).
    "admin_export_personal_cancel", "admin_export_personal_create", "admin_export_personal_get", "admin_export_personal_list", "admin_export_personal_sources",
    // BP82 RD.3: member-accessible product feedback capabilities across HTTP, MCP, CLI & Flows.
    "admin_feedback_get", "admin_feedback_list", "admin_feedback_submit",
    // File-based export importers (BP53): dry-run preview and queued import execution across Drive, Calendar and Contacts.
    "admin_import_cancel", "admin_import_get", "admin_import_list", "admin_import_preview", "admin_import_start",
    "admin_interface_get",
    // Caller's own effective administrative standing (SR-I.2 / Part O.1).
    "admin_me",
    "automation_connection_list",
    // A person's connections to outside MCP servers, and the calls through them their Copilot and agent make (X8).
    "automation_connection_operations", "automation_connection_read", "automation_connection_write",
    "automation_connector_add", "automation_connector_change", "automation_connector_check", "automation_connector_code_upload", "automation_connector_connect", "automation_connector_delete",
    "automation_connector_disconnect", "automation_connector_finish", "automation_connector_list",
    // Three-layer data sync connections, published nodes, schema drift & freshness (BP52; admin node/grant/template/oversight tools follow workspace.mcpAdministration).
    "automation_dataconnection_personal_policy", "automation_dataconnection_list", "automation_dataconnection_create",
    "automation_dataconnection_update", "automation_dataconnection_delete", "automation_dataconnection_test",
    "automation_datanode_list", "automation_datanode_versions", "automation_datanode_read", "automation_datanode_write",
    "automation_datasync_sync", "automation_datasync_adhoc", "automation_datasync_schema_list", "automation_datasync_schema_acknowledge",
    "automation_sync_freshness_get", "automation_sync_now",
    // The task of a mention in Chat, read and answered by its author in the conversation's view (AP6).
    "automation_mentiontask_get", "automation_mentiontask_answer",
    // A decision a flow's run waits for is answered by the people it names, programs among them (F3).
    "automation_decision_answer", "automation_decision_list", "automation_flow_create", "automation_flow_list", "automation_flow_get", "automation_flow_update", "automation_flow_delete",
    "automation_flow_export", "automation_flow_import",
    "automation_flow_revision_list", "automation_flow_run", "automation_flow_taskowner_set", "automation_flow_turnoff", "automation_flow_verify",
    "automation_function_list", "automation_starter_list", "automation_run_list", "automation_run_cancel", "automation_run_get", "automation_run_resume",
    "automation_schedule_preview",
    // Records found in a spreadsheet's table, and the caller's flows offered to other agents over A2A (F4).
    "automation_table_find", "automation_agent_list",
    // What a person's agent decided about a flow that starts on its judgment (WA4).
    "automation_judgment_list",
    // Discover's templates (F2). Drafting a flow from words is a tool only where a model serves it, and none is connected here.
    "automation_template_list",
    // BP78: Cross-system W3C trace timeline, payload-free external record references, and declared process drivers (model-free ready).
    "automation_driver_declare", "automation_driver_get", "automation_driver_list", "automation_driver_reportHandover",
    "automation_externalRef_get", "automation_externalRef_list", "automation_externalRef_refreshStatus", "automation_externalRef_resolveAnchor", "automation_externalRef_upsert",
    "automation_trace_list", "automation_trace_timeline",
    // BP79: Outside connection health & circuit breakers + optional OTel GenAI telemetry for outside agents (model-free ready).
    "automation_health_get", "automation_health_list", "automation_health_probe", "automation_health_recordObservation",
    "automation_outsideAgents_telemetry_record", "automation_outsideAgents_telemetry_summary",
    // BP52 Step C: incoming-webhook flow starters with HMAC signature verification and secret rotation.
    "automation_webhook_create", "automation_webhook_get", "automation_webhook_list", "automation_webhook_update", "automation_webhook_rotatesecret", "automation_webhook_delete",
    // The calendar's tools: time for programs and business calendars (G4), saving the organization's calendars being administration;
    // then calendars, events, free and busy and sharing on the workspace's own store (L1).
    "calendar_timezone_list", "calendar_time_resolve", "calendar_businesscalendar_list", "calendar_businesscalendar_get", "calendar_businesscalendar_compare",
    "calendar_workingday_add", "calendar_workinghours_save",
    // BP34: bookable rooms & buildings, working locations, Time Insights, and automatic events from Mail.
    "calendar_building_list", "calendar_resource_list", "calendar_resource_availability",
    "calendar_worklocation_list", "calendar_worklocation_set", "calendar_worklocation_clear",
    "calendar_insights_get",
    "calendar_mail_preference_get", "calendar_mail_preference_set", "calendar_mail_sync",
    "calendar_scheduling_personal", "calendar_scheduling_reserve",
    "calendar_calendar_list", "calendar_calendar_create", "calendar_calendar_discover", "calendar_calendar_subscribe", "calendar_calendar_unsubscribe", "calendar_calendar_update", "calendar_calendar_delete",
    // Organizers manage their own appointment schedules. Guests use the published booking page.
    "calendar_appointment_available", "calendar_appointment_create", "calendar_appointment_get", "calendar_appointment_list", "calendar_appointment_publish", "calendar_appointment_reserve", "calendar_appointment_update", "calendar_appointment_withdraw", "calendar_booking_cancel", "calendar_booking_get",
    "calendar_event_list", "calendar_event_get", "calendar_event_create", "calendar_event_update", "calendar_event_delete", "calendar_event_import", "calendar_event_export",
    // RFC 5545 .ics import with UID deduplication (BP53).
    "calendar_ics_import",
    // BP81 Part CL: external calendar coexistence providers, member account links, busy sync, and optional write-back.
    "calendar_provider_list", "calendar_externalAccount_list", "calendar_externalAccount_connect", "calendar_externalAccount_update",
    "calendar_externalAccount_disconnect", "calendar_externalAccount_sync", "calendar_external_write",
    "calendar_google_authorize", "calendar_google_list", "calendar_google_sync", "calendar_conflict_get", "calendar_conflict_resolve",
    // Answering an invitation, for the whole event or one occurrence, or by a mail program's iTIP reply (G7).
    "calendar_event_respond", "calendar_reminder_set",
    "calendar_freebusy_query", "calendar_access_list", "calendar_access_share", "calendar_access_remove",
    // To-dos, shown as Tasks beside the calendar: lists, to-dos and their pending, planned blocks, steps and assigning (L2).
    "todos_list_list", "todos_list_create", "todos_list_update", "todos_list_delete", "todos_list_access", "todos_list_share", "todos_list_unshare",
    "todos_item_list", "todos_item_get", "todos_item_create", "todos_item_update", "todos_item_schedule", "todos_item_unschedule",
    "todos_item_complete", "todos_item_reopen", "todos_item_confirm", "todos_item_dismiss", "todos_item_follow", "todos_item_assign", "todos_item_delete", "todos_item_delegate", "todos_item_review",
    "todos_rules_settings", "todos_rules_configure", "todos_rules_suggest", "todos_rules_accept", "todos_rules_undo",
    // Automatic translation in Chat and glossary lookup for document translation (A5, AI-07).
    "translation_status_get", "translation_automatic_set", "translation_glossary_list",
    // Where the organization's data lives and may go (G9, BP38); planning a move and registering regions are administration.
    "region_region_list", "region_assignment_get", "region_residency_check", "region_compliance_report", "region_department_list",
    "regionfixture_data_handle", "regionfixture_data_count", "regiontarget_transport_set", "regiontarget_organization_return", "regiontarget_transport_get",
    "flowsfixture_chat_message_list", "flowsfixture_chat_message_send", "flowsfixture_mail_deliver", "flowsfixture_mail_read",
    "flowsfixture_table_access_set", "flowsfixture_table_column_remove", "flowsfixture_table_create", "flowsfixture_table_read", "flowsfixture_table_row_add",
    "flowsfixture_todo_create", "flowsfixture_todo_list",
    // Built-in Chat works out of the box on SQLite and PostgreSQL without Matrix/Tuwunel, exposing its full MCP toolset.
    "chat_agent_appoint", "chat_agent_ask", "chat_agent_feedback", "chat_agent_get", "chat_agent_home",
    "chat_agent_mode_set", "chat_agent_sources", "chat_agent_stop", "chat_agent_update", "chat_call_start",
    "chat_conversation_avatar_clear", "chat_conversation_avatar_set",
    "chat_conversation_browse", "chat_conversation_clear", "chat_conversation_common", "chat_conversation_create", "chat_conversation_delete", "chat_conversation_get",
    "chat_conversation_history_set", "chat_conversation_join", "chat_conversation_leave", "chat_conversation_list",
    "chat_conversation_self", "chat_conversation_update", "chat_digest_get", "chat_digest_subscribe", "chat_direct_find",
    "chat_emoji_list", "chat_emoji_upload",
    "chat_ephemeral_create", "chat_ephemeral_display", "chat_ephemeral_end", "chat_ephemeral_timer_set",
    "chat_faq_list", "chat_faq_update", "chat_file_check", "chat_file_grant", "chat_file_list",
    "chat_flag_list", "chat_flag_resolve", "chat_flowmessage_preview", "chat_forward_preview",
    "chat_forwardrule_create", "chat_forwardrule_customize", "chat_forwardrule_list", "chat_forwardrule_members",
    "chat_forwardrule_pause", "chat_forwardrule_preview", "chat_forwardrule_remove", "chat_forwardrule_resume",
    "chat_inactive_decide", "chat_inactive_list", "chat_inactive_scan", "chat_invitation_list", "chat_invitation_respond",
    "chat_join_request", "chat_link_preview", "chat_link_read", "chat_link_resolve", "chat_meeting_confirm", "chat_meeting_get", "chat_meeting_list", "chat_meeting_minutes_post",
    "chat_meeting_propose", "chat_meeting_vote", "chat_member_add", "chat_member_list", "chat_member_remove",
    "chat_member_update", "chat_mention_list", "chat_message_cards", "chat_message_edit", "chat_message_forward", "chat_message_get",
    "chat_message_list", "chat_message_locate", "chat_message_pin", "chat_message_remove", "chat_message_search",
    "chat_message_send", "chat_message_star", "chat_message_to_inbox", "chat_message_to_task", "chat_message_unpin", "chat_message_unstar",
    "chat_notification_get", "chat_notification_list", "chat_pin_list",
    "chat_poll_close", "chat_poll_create", "chat_poll_get", "chat_poll_list", "chat_poll_remind", "chat_poll_vote",
    "chat_preference_update", "chat_reaction_add", "chat_reaction_remove", "chat_read_mark", "chat_receipt_list", "chat_recipient_search",
    "chat_section_assign", "chat_section_create", "chat_section_delete", "chat_section_list", "chat_section_reorder", "chat_section_update",
    "chat_spacegroup_apply", "chat_spacegroup_list", "chat_spacegroup_preview",
    "chat_standup_compile", "chat_standup_get", "chat_standup_run", "chat_standup_set", "chat_standup_submit",
    "chat_starred_list", "chat_status_get", "chat_survey_answer", "chat_survey_close", "chat_survey_create", "chat_survey_get",
    "chat_survey_list", "chat_thread_follow", "chat_thread_list", "chat_thread_resolve", "chat_todos_board",
    "chat_todos_preferences_set", "chat_unread_get", "chat_unread_mark", "chat_upload_prepare", "chat_voice_get", "chat_voice_send",
    // Mail says how it stands and which mailboxes the caller may use, also before a mail server is set up (E1);
    // Web Mail finds, reads, marks and sends, and shared mailboxes' members are managed by those who may (E2).
    "mail_status_get", "mail_mailbox_list", "mail_message_search", "mail_thread_get", "mail_message_mark", "mail_message_star", "mail_attachment_get", "mail_upload_prepare",
    "mail_message_send", "mail_message_reply", "mail_message_forward", "mail_shared_list", "mail_shared_member_set",
    "mail_outbox_get", "mail_outbox_undo", "mail_outbox_retry", "mail_undo_preference_get", "mail_undo_preference_update",
    // People connect the mailboxes they already have at Gmail, Microsoft 365 or by IMAP, by a password or OAuth, find the
    // shared ones Microsoft 365 gives them and open delegated ones (E3); finishing a sign-in is the callback's alone. The
    // fixture points Google's and Microsoft's addresses at the tests' stand-in.
    "mail_account_list", "mail_account_connect", "mail_account_imap_add", "mail_account_imap_connect", "mail_account_shared_add", "mail_account_shared_find",
    "mail_account_remove", "mailfixture_provider_point",
    // A message as an .eml, an attached one opened in place, remote pictures fetched by the workspace, each recipient's
    // delivery and who may open a sheet put in a message (E4); the Admin search of deliveries is administration.
    "mail_message_original_get", "mail_attachment_preview", "mail_remote_get", "mail_delivery_get", "mail_card_check",
    // Drafts kept in the mailbox's Drafts, folders and labels with their counts, Archive, Delete and Move to Inbox, and
    // an inbox kept watched for new mail (E2's second part).
    "mail_draft_save", "mail_draft_get", "mail_draft_send", "mail_draft_discard", "mail_folder_list", "mail_label_create", "mail_label_rename",
    "mail_label_delete", "mail_message_label", "mail_message_move", "mail_mailbox_watch",
    "mail_signature_get", "mail_signature_update",
    "mail_vacation_get", "mail_vacation_update",
    // A member can manage their own imports through a program. Only their browser accepts the old mailbox login.
    "mail_import_personal_create", "mail_import_personal_list", "mail_import_personal_run", "mail_import_personal_retry", "mail_import_personal_stop", "mail_import_personal_end",
    // BP23 member self-service personal mail import jobs (IMAP, MBOX, EML).
    "mail_import_personal_job_list", "mail_import_personal_job_get", "mail_import_personal_job_start", "mail_import_personal_job_cancel",
    // Mail core policies, aliases, sender blocking, personalized bulk email (BP22), Mail CRM context lookup (BP24), and mailPart anchor resolution (BP87).
    "mail_alias_list", "mail_anchor_resolve", "mail_app_password_list", "mail_app_password_revoke", "mail_access_policy_get", "mail_security_policy_get", "mail_sender_list", "mail_sender_block", "mail_sender_unblock", "mail_bulk_send",
    "mail_ai_crm_context", "mail_external_policy_get", "mail_external_sync", "mail_group_identities",
    // The graph beside the index (KG2) and bitemporal facts & conflict review (BP68 Requirement U). Answers are offered only where the organization chose a model for them.
    "knowledge_search", "knowledge_source_list", "knowledge_passage_get", "knowledge_ontology_describe", "knowledge_ontology_apply", "knowledge_graph_context", "knowledge_entity_get", "knowledge_entity_search", "knowledge_entity_related",
    "knowledge_expertise_search", "knowledge_expertise_mine", "knowledge_expertise_correct", "knowledge_searchbackend_status", "knowledge_searchbackend_test", "knowledge_search_rebuild",
    "knowledge_ontology_suggestions", "knowledge_ontology_propose",
    "knowledge_fact_record", "knowledge_facts_list", "knowledge_fact_history", "knowledge_conflict_list", "knowledge_conflict_resolve",
    // BP92: Forward-only decision evidence extraction (`ai.extraction`, default OFF under BP93) is omitted until enabled.
    "knowledge_notebook_list", "knowledge_notebook_get", "knowledge_notebook_create", "knowledge_notebook_update", "knowledge_notebook_delete",
    "knowledge_notebook_source_add", "knowledge_notebook_source_remove",
    "sites_access_get", "sites_draft_update", "sites_draft_versions", "sites_file_read", "sites_part_read", "sites_part_replace", "sites_home_check", "sites_home_get", "sites_preview_create",
    "sites_project_create", "sites_project_get", "sites_project_list", "sites_project_update",
    "sites_proposal_accept", "sites_proposal_create", "sites_proposal_list", "sites_proposal_reject",
    "sites_release_list", "sites_release_publish", "sites_release_restore", "sites_release_unpublish", "sites_analytics_get",
    // A Site's bound data, as the caller; making and changing a binding is for people, and an agent proposes one (S2). A record tried unsaved (S3).
    "sites_binding_list", "sites_binding_validate", "sites_binding_describe", "sites_binding_query", "sites_binding_try", "sites_binding_mutate", "sites_binding_export",
    "sites_binding_cell_read", "sites_binding_cell_write",
    // BP56: Forms bound 1:1 to smart tables (AI draft/suggest/summarize tools appear once a model is connected).
    "forms_form_create", "forms_form_fields", "forms_form_get", "forms_form_list", "forms_form_update", "forms_form_delete", "forms_form_publish", "forms_form_unpublish", "forms_sheet_link", "forms_templates_list",
    "forms_response_submit", "forms_response_list", "forms_response_get", "forms_response_mine", "forms_response_update", "forms_response_delete", "forms_response_summary",
    "forms_quiz_grade", "forms_quiz_release", "forms_policy_get",
    "notifications_device_list", "notifications_device_register", "notifications_device_revoke", "notifications_device_unregister",
    "notifications_notification_count", "notifications_notification_list", "notifications_notification_read", "notifications_notification_remove",
    "notifications_notification_test", "notifications_preference_get", "notifications_preference_update", "notifications_status_get",
    "notifications_subscription_get", "notifications_subscription_list", "notifications_subscription_set",
    // A person's own held mentions, listed and undone before the organization's delay ends (MN1).
    "notifications_mention_pending", "notifications_mention_undo",
    // Administrators' notices are refused to anyone else; how the organization's own mail leaves is administration (K3).
    "notifications_notice_send", "notifications_notice_list",
    // BP62 Part K: Unified Attention inbox, pacing card, detail panel, snooze/dismiss/mute, and digest (admin sweep/metrics/capalerts follow workspace.mcpAdministration).
    "notifications_attention_kinds", "notifications_attention_list", "notifications_attention_get", "notifications_attention_nextcard",
    "notifications_attention_present", "notifications_attention_open", "notifications_attention_collapse",
    "notifications_attention_act", "notifications_attention_snooze", "notifications_attention_dismiss", "notifications_attention_restore",
    "notifications_attention_mutekind", "notifications_attention_preferences_get", "notifications_attention_preferences_update",
    "notifications_attention_create", "notifications_attention_digest",
    "notificationsfixture_call_ring", "notificationsfixture_mail_catch", "notificationsfixture_mail_list", "notificationsfixture_meeting_invite", "notificationsfixture_mention_create", "notificationsfixture_mention_remove", "notificationsfixture_push_point",
    "notificationsfixture_server_offer", "notificationsfixture_server_list",
    "rtc_call_get", "rtc_call_list", "rtc_call_ringing", "rtc_call_join", "rtc_call_answer", "rtc_call_leave", "rtc_call_end",
    "rtc_call_update", "rtc_participant_hand", "rtc_hand_lower", "rtc_participant_admit", "rtc_participant_remove", "rtc_participant_restrict", "rtc_service_get", "rtc_network_check",
    "meet_file_list", "meet_upload_prepare", "meet_meeting_create", "meet_meeting_get", "meet_meeting_list", "meet_meeting_update", "meet_session_create",
    "meet_session_join", "meet_session_list", "meet_call_start", "meet_message_post", "meet_message_list", "meet_attendance_get", "meet_attendance_set", "meet_attendance_export",
    // The agent that hosts a meeting (MA1) and floor coordination across several agents (AX5): appointed, read, changed, held, resumed, stopped and granted the floor by programs as by the page.
    "meet_agent_appoint", "meet_agent_get", "meet_agent_update", "meet_agent_hold", "meet_agent_resume", "meet_agent_stop", "meet_agent_floor",
    // Attending agent planning, strictly private post-meeting notes (MA10), and dual-gated reminder/ringer availability (ADR 0117).
    "meet_attendee_agent_availability", "meet_attendee_agent_set", "meet_attendee_notes_get", "meet_attendee_notes_list", "meet_call_answer_agent",
    // Presenting a workspace file in a call (MA4): start, stop, view and get over HTTP, MCP, CLI and flows.
    "meet_present_start", "meet_present_stop", "meet_present_view", "meet_present_get",
    // Live caption translation preferences per listener (MA11); translated captions and spoken interpretation require configured models.
    "meet_translation_get", "meet_translation_set",
    // Hosting by the agenda (MA5): reading, updating, advancing, parking, recording decisions/actions, calling hands in order and instructing.
    "meet_agenda_get", "meet_agenda_update", "meet_agenda_advance", "meet_agenda_park", "meet_agenda_decide", "meet_hand_next", "meet_agent_instruct",
    // Grounded meeting Q&A and Sources panel (MA6): meet_sources_list and meet_openquestion_add (meet_agent_ask appears once a model serves copilot.callHost).
    "meet_sources_list", "meet_openquestion_add",
    // In-call interaction (MA7): polls, quick quizzes, Q&A queue, emoji reactions and breakout rooms (no model required).
    "meet_poll_create", "meet_poll_vote", "meet_poll_close", "meet_poll_get",
    "meet_question_submit", "meet_question_list", "meet_question_vote", "meet_question_answer", "meet_question_hide",
    "meet_reaction_send", "meet_reaction_set", "meet_reaction_summary",
    "meet_breakout_create", "meet_breakout_assign", "meet_breakout_open", "meet_breakout_broadcast", "meet_breakout_help", "meet_breakout_close", "meet_breakout_get",
    // After the meeting (MA9): posting/approving minutes, inspecting post status, listing/checking/muting action-item follow-ups.
    "meet_minutes_post", "meet_minutes_status", "meet_followup_list", "meet_followup_check", "meet_followup_mute",
    // Meeting management, external guest invites, device preferences, audited media API and in-call assistant (BP27).
    "meet_host_delegate", "meet_external_invite", "meet_external_revoke", "meet_preferences_get", "meet_preferences_update",
    "meet_media_get", "meet_media_recording_get", "meet_media_transcript_get", "meet_assistant_ask",
    // Tidying what was said is offered once an organization turned it on; what would read aloud can always be asked (V5).
    "recording_permission_check",
    // Recordings (R5): what a call's people see of one, and each recording's own reading, export, sharing and deleting.
    // Starting one is listed once a recorder is configured, which this workspace has not.
    "recording_call_get", "recording_recording_stop", "recording_recording_get", "recording_recording_list", "recording_recording_export",
    "recording_recording_share", "recording_recording_delete", "transcription_transcript_get", "transcription_transcript_find", "transcription_transcript_export", "transcription_transcript_edit", "transcription_transcript_search", "transcription_transcript_file", "minutes_summary_get", "minutes_summary_find", "minutes_summary_edit", "minutes_summary_export", "minutes_summary_notify", "minutes_summary_propose", "models_voice_get", "models_voice_set", "models_speech_get",
    // A person's own model (A2), current AI allowances (BP19, GEN-013), and AI disclosure provenance/preferences (BP65); learning/release/role capabilities are absent without a configured model (BP70 / Part P.3); the fixture's document summaries ask the model inside the call, with no availability of their own.
    "models_allowances_get", "models_disclosure_inspect", "models_disclosure_preferences_get", "models_disclosure_preferences_set", "models_personal_get", "models_personal_set", "modelsfixture_document_summarize",
    "localization_preferences_get", "localization_preferences_update", "localization_preferences_reset", "localization_resolution_explain",
    // The texts an organization published for its language, as its pages show them (G3.2); publishing them is administration.
    "localization_catalog_texts",
    "copilot_context_resolve", "copilot_profile_read",
    "copilot_meetingprep_settings", "copilot_meetingprep_configure", "copilot_meetingprep_get", "copilot_meetingprep_format", "copilot_meetingprep_expand",
    "copilot_meeting_reviewdistribution", "copilot_meeting_distribute",
    "copilot_run_cancel", "copilot_run_read", "copilot_run_steer",
    "copilot_session_list", "copilot_session_read", "copilot_session_remove",
    // BP80: Model-free deterministic process context & completed-case examples for the secretary (`automation.flows`).
    "copilot_process_context",
    // Times in natural language read under an explicit frame (G8).
    "copilot_time_resolve",
    // Drive-backed temporary upload folder for Copilot attachments.
    "copilot_upload_prepare",
    // A person's choice of having answers read aloud; the reading itself needs a speech model (V5).
    "copilot_speech_get", "copilot_speech_set",
    // The person's Workspace Agent: its name and face, its rules and their explanation, its memory (WA1).
    "copilot_agent_get", "copilot_agent_update", "copilot_agent_face", "copilot_policy_get", "copilot_policy_update", "copilot_policy_explain",
    "copilot_memory_list", "copilot_memory_save", "copilot_memory_remove",
    // Place-scoped memory per meeting series and per Chat space (AX3; AGH-015, AGH-016), strictly apart from personal memory.
    "copilot_place_memory_list", "copilot_place_memory_get", "copilot_place_memory_add", "copilot_place_memory_update", "copilot_place_memory_forget", "copilot_place_memory_clear",
    // Gems, research report history, and connected apps overview (BP29; daily briefings require a configured model under BP70 / Part P.3; outside connectors consolidated onto X6/X8 in BP66/ADR 0080).
    "copilot_gem_list", "copilot_gem_get", "copilot_gem_create", "copilot_gem_update", "copilot_gem_delete",
    "copilot_research_get", "copilot_research_list",
    "copilot_apps_status",
    // The agent at work on its own: its state, its wakes and stop (WA2). Its proposals are requests its person decides (AP3).
    "copilot_agent_status", "copilot_agent_wake", "copilot_agent_stop", "copilot_agent_resume",
    // BP62 Part K.7: proactive wake cadence settings and spend/queue-load preview.
    "copilot_wake_get", "copilot_wake_set", "copilot_wake_preview",
    "copilot_agent_voice_get", "copilot_agent_voice_send",
    // My agents (AP4): the person's agents, what each did by task, and undoing an act by its capability's own undo.
    // Appointments (identity.delegation.*) are kept only with accounts, not in a local workspace.
    "identity_agent_list", "identity_agent_pause", "identity_agent_resume", "identity_activity_list", "identity_activity_undo",
    // Skills a person writes (WA6) and role skills for hosting/managing (AX4) are hidden without a configured model (BP70 / Part P.3).
    // The person's rule of which flows' approvals their agent gives; the agent's step is a step of flows alone (WA4).
    "copilot_approvals_get", "copilot_approvals_set",
    // Personal scheduled assistant actions backed by zoned flows (BP36).
    "copilot_schedule_list", "copilot_schedule_create",
    // Unified pending changes revising AP5 (BP60 Part N): listing, reading, opening details, confirming, asking for changes, discarding, and one-step undo.
    "copilot_pendingchange_list", "copilot_pendingchange_get", "copilot_pendingchange_markopened", "copilot_pendingchange_confirm",
    "copilot_pendingchange_requestchanges", "copilot_pendingchange_discard", "copilot_pendingchange_undo",
    ...["contact_create", "contact_get", "contact_list", "contact_update", "contact_delete", "contact_hide", "contact_duplicates", "contact_duplicates_all", "contact_merge",
      "batch_create", "contact_combine", "contact_trash", "duplicates_dismiss", "frequent_list", "trash_list", "trash_change",
      "source_import", "csv_import", "source_export", "source_list",
      "label_list", "label_create", "label_update", "label_delete", "label_assign", "label_resolve",
      "other_list", "other_record", "other_promote", "other_dismiss",
      "external_list", "external_get",
      "addressbook_search", "addressbook_resolve", "directory_list"].map(name => "contacts_" + name),
    // BP55 Step 2: Unified Approvals Hub, versioned approval templates, conditional & DoA chains, and personal delegation lookups.
    "approvals_hub_list", "approvals_request_list", "approvals_request_get", "approvals_request_preview", "approvals_request_create",
    "approvals_request_decide", "approvals_request_return", "approvals_request_resubmit", "approvals_request_withdraw",
    "approvals_approver_add", "approvals_request_comment", "approvals_request_summarize", "approvals_request_remind",
    "approvals_template_starters", "approvals_template_list", "approvals_template_get",
    "approvals_delegate_get", "approvals_agent_delegation_list",
    // BP73: Working decisions, versioned options, pinned materials, recommendations, rationale, linked actions, and human-confirmed proposals (model-free ready).
    "projects_decision_create", "projects_decision_get", "projects_decision_list", "projects_decision_update", "projects_decision_withdraw", "projects_decision_reopen",
    "projects_option_add", "projects_option_update", "projects_option_remove",
    "projects_material_attach", "projects_material_detach",
    "projects_recommend", "projects_decide", "projects_action_link",
    "projects_proposal_list", "projects_proposal_confirm", "projects_proposal_decline",
    // BP74: "who decides this?", guidance routing, and delegated agent decisions (projects.core; authorization_decisionRights_* is gated by projects.governance under BP93).
    "copilot_projects_route",
    "projects_rights_whoDecides", "projects_agent_decide", "projects_agent_review", "projects_agent_reopen", "projects_agent_listUnreviewed",
    // BP77: Separated stage timings, graded outside outcomes, and bitemporal decision outcome ladder (model-free ready).
    "automation_stages_record", "automation_stages_summary",
    "automation_outcomes_record", "automation_outcomes_list", "automation_outcomes_summary",
    "projects_outcome_recordStep", "projects_outcome_withdrawStep", "projects_outcome_list",
    // BP89: Bitemporal decision evidence items and decision anchor resolution (`projects_evidence_explain` & `projects_evidence_mine` are gated by `projects.governance`, default OFF under BP93).
    "projects_anchor_resolve",
    "projects_evidence_list", "projects_evidence_add", "projects_evidence_update", "projects_evidence_withdraw",
    "projects_evidence_confirm",
    // BP90: Non-voting one-action stances (`projects.governance`, default OFF under BP93) are omitted until enabled.
    // BP75: Decision briefs (read/list/share), bitemporal rationale history/record, rights-filtered precedents, and explicit conditions (model-free ready; brief.generate & rationale.draft require a model for humans).
    "projects_brief_get", "projects_brief_list", "projects_brief_share",
    "projects_condition_add", "projects_condition_list",
    "projects_precedent_exceptionCount", "projects_precedent_search",
    "projects_rationale_history", "projects_rationale_record",
    // BP76: Lightweight post-decision reviews (projects.core); types, completeness, holds, measures, and datasets are gated by projects.governance / ai.operations under BP93.
    "projects_review_complete", "projects_review_get", "projects_review_list", "projects_review_schedule", "projects_review_triggerDue",
    // BP83-Lite: Lightweight decision time controls (deadline, option closing, validity windows, supersession, task links; projects.core).
    "projects_time_checkDue", "projects_time_get", "projects_time_linkTask", "projects_time_set",
    // ADR 0117: Projects, Shared Project access, Asynchronous Advisor, Post-Decision Watches, and Flexible Goal Reports.
    "authorization_project_policy_get", "authorization_project_policy_set",
    "projects_identity_me",
    "projects_material_read", "projects_project_remove", "projects_project_transfer",
    "workbench_activity_list",
    "projects_project_create", "projects_project_get", "projects_project_digest", "projects_project_list", "projects_project_update",
    "projects_project_participants_set", "projects_project_share_list", "projects_project_share_grant", "projects_project_share_revoke",
    "projects_project_bind", "projects_project_unbind", "projects_project_approval_start",
    "projects_project_archive", "projects_project_reopen",
    "projects_project_advisor_run", "projects_project_advisor_list", "projects_project_advisor_update",
    "projects_project_watch_create", "projects_project_watch_list", "projects_project_watch_evaluate", "projects_project_watch_dismiss",
    "projects_project_report_generate", "projects_project_report_list", "projects_project_report_resource",
    // BP84-Lite: projects_policy_* (`policies`, default OFF under BP93) is omitted until enabled.
    // BP92: projects_extraction_inbox (`ai.extraction`, default OFF under BP93) is omitted until enabled.
    // Outside subscriptions are the host's, as tasks are (X1).
    ...["subscription_create", "subscription_list", "subscription_get", "subscription_update", "subscription_delete", "subscription_rotate", "subscription_test",
      "delivery_list", "event_list"].map((name) => `workspace_${name}`),
    // The skills, and the rest of an answer cut for its length, are the host's too (X7); start page (HP1).
    "workspace_skills_list", "workspace_skills_get", "workspace_result_continue", "workspace_startpage_get", "workspace_startpage_set",
    // The image file for programs (P1.2, P1.3): its state, its frame set or reset, and one made from a picture.
    // Image exports need a configured renderer. Unlike page rendering, they do not require a ready browser.
    ...modules.covers.reason === "unconfigured" ? [] : ["media_image_export"],
    "media_image_get", "media_image_transform", "media_image_reset", "media_image_create"].sort());
  // The server says which modules it has and which this deployment loaded.
  const loaded = JSON.parse((await call("tools/call", { name: "workspace_module_list", arguments: {} })).result.content[0].text);
  type Listed = { id: string; state: string };
  // The server runs for the tests, so it has the models and flows fixtures too.
  expect(loaded.filter((module: Listed) => module.state !== "planned").map((module: Listed) => `${module.id} ${module.state}`))
    .toEqual(["exchange running", "covers running", "workbench running", "files running", "drive running", "nextcloud running", "slack running", "feishu running", "chatwebhooks running", "dingtalk running", "discord running", "teams running", "googlechat running", "wecom running", "office running", "features running", "admin running", "knowledge running", "organization running", "translation running", "directoryfixture running", "authorization running",
      // The region module answers where an organization's data lives since G9; its two fixtures stand for the services that ask it and for a second region.
      "region running", "regionfixture running", "regiontarget running",
      "localization running", "media running", "mail running", "mailfixture running", "calendar running", "todos running", "chat running", "rtc running", "meet running", "recording running", "transcription running", "minutes running", "contacts running", "models running", "modelsfixture running", "outbound running", "notifications running", "notificationsfixture running", "sites running", "forms running", "automation running", "flowsfixture running", "approvals running", "projects running", "copilot running", "agui running", "a2a running",
      // My agents is there for the one person of a workspace without accounts too (AGP-040).
      "identity running"]);
  // A module whose place is made and which is not built yet is listed as planned. None is now: media was the last.
  expect(loaded.filter((module: Listed) => module.state === "planned").map((module: Listed) => module.id)).toEqual([]);
  expect(loaded.find((module: { id: string }) => module.id === "office")).toMatchObject({ requires: ["workspace.documents"], provides: ["office.pending-change-worktrees", "office.forms-port", "office.base-reporting"] });
  // A tool that cannot do what was asked says why instead of failing the request.
  const refused = await call("tools/call", { name: "drive_folder_create", arguments: { project: "yes" } });
  expect(refused.result).toMatchObject({ isError: true, content: [{ type: "text", text: "name is needed. project must be boolean." }] });
  expect((await request.get(endpoint)).status()).toBe(405);
  expect((await request.post(endpoint, { headers: { Host: "elsewhere.example:3010" }, data: {} })).status()).toBe(403);

  await test.step("render a page through the optional cover service", async step => {
    step.skip(!modules.covers?.ready, "the workspace server cannot draw pages here");
    const wrong = await call("tools/call", { name: "office_page_render", arguments: { unit: "pdf", content: {} } });
    expect(wrong.result).toMatchObject({ isError: true, content: [{ type: "text", text: "unit must be one of sheet, doc, slide, board, base." }] });
    const drawn = await call("tools/call", { name: "office_page_render", arguments: { unit: "sheet", content: {
      id: "mcp-check", sheetOrder: ["s1"], sheets: { s1: { id: "s1", name: "Sheet1", cellData: { 0: { 0: { v: "Drawn for a program" } } } } },
    } } });
    expect(drawn.result.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(drawn.result.content[0].data, "base64").subarray(1, 4).toString()).toBe("PNG");
  });
});

test("serves a capability over HTTP and MCP from one definition and one implementation", async ({ request }) => {
  const mcp = async (method: string, params: object = {}) => (await request.post(`${SERVER}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method, params },
  })).json();
  const http = (id: string, input: object) => request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });

  // The catalog describes each capability once: its schemas, the channels it is served over, whether it can run.
  const catalog = await (await request.get(`${SERVER}/workspace-api/capabilities`)).json();
  const create = catalog.find((entry: { id: string }) => entry.id === "drive.folder.create");
  expect(create).toMatchObject({ module: "drive", kind: "command", effect: "write", channels: ["http", "mcp", "cli", "automation"], availability: { state: "ready" } });
  // MCP's tool, the HTTP route and the description of the interface carry that one schema.
  const tools = (await mcp("tools/list")).result.tools;
  // A command's tool also takes the idempotency key an agent sends it again with (AGF-019).
  expect(tools.find((tool: { name: string }) => tool.name === "drive_folder_create").inputSchema)
    .toEqual({ ...create.input, properties: { ...create.input.properties, idempotencyKey: expect.objectContaining({ type: "string" }) } });
  const described = await (await request.get(`${SERVER}/workspace-api/openapi.json`)).json();
  expect(described.paths["/workspace-api/capabilities/drive.folder.create"].post.requestBody.content["application/json"].schema).toMatchObject({ required: ["name"] });

  // What is made one way is seen the other way, through the same implementation.
  const overHttp = await (await http("drive.folder.create", { name: "Made over HTTP" })).json();
  const overMcp = JSON.parse((await mcp("tools/call", { name: "drive_folder_create", arguments: { name: "Made over MCP" } })).result.content[0].text);
  const listedOverHttp = await (await http("drive.file.list", {})).json();
  const listedOverMcp = JSON.parse((await mcp("tools/call", { name: "drive_file_list", arguments: {} })).result.content[0].text);
  expect(listedOverHttp).toEqual(listedOverMcp);
  expect(listedOverHttp.map((file: { name: string }) => file.name).sort()).toEqual(["Made over HTTP", "Made over MCP"]);
  expect(overHttp).toMatchObject({ kind: "folder", parentId: null });
  expect(overMcp).toMatchObject({ kind: "folder", parentId: null });

  // A refusal is the same on both, with its code over HTTP. A folder one has no role on is answered as one that is not
  // there, so a refusal says nothing of what exists.
  const refused = await http("drive.folder.create", { name: "Lost", folder: "no-such-folder" });
  expect(refused.status()).toBe(404);
  expect(await refused.json()).toEqual({ code: "not_found", message: "There is no such file, or it has not been shared with you.", retryable: false });
  expect((await mcp("tools/call", { name: "drive_folder_create", arguments: { name: "Lost", folder: "no-such-folder" } })).result)
    .toMatchObject({ isError: true, content: [{ text: "There is no such file, or it has not been shared with you." }] });
  const invalid = await http("drive.folder.create", { project: "yes" });
  expect(invalid.status()).toBe(400);
  expect(await invalid.json()).toEqual({ code: "invalid_input", message: "name is needed. project must be boolean.", retryable: false });
  expect((await http("drive.file.read", { id: "no-such-file" })).status()).toBe(404);
});

test("lets a program organize the files the way a person does in Drive", async ({ request }) => {
  const tool = async (name: string, input: object) => (await request.post(`${SERVER}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  })).json().then((answer) => answer.result);
  const made = async (name: string, input: object) => JSON.parse((await tool(name, input)).content[0].text);
  const refusal = async (name: string, input: object) => {
    const result = await tool(name, input);
    expect(result.isError).toBe(true);
    return result.content[0].text as string;
  };
  const catalog = async (): Promise<{ id: string; name: string; parentId: string | null; trashedAt?: number; starred?: boolean }[]> =>
    request.get(`${SERVER}/workspace-api/files`).then((response) => response.json());

  // A folder and a project, and a document a person made, with something in it.
  const plans = await made("drive_folder_create", { name: "  Plans  " });
  expect(plans).toMatchObject({ kind: "folder", name: "Plans", parentId: null });
  const team = await made("drive_folder_create", { name: "Team space", project: true });
  expect(team).toMatchObject({ kind: "project", parentId: null });
  const brief = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "doc", name: "Brief", parentId: null } }).then((response) => response.json());
  expect((await request.put(`${SERVER}/workspace-api/files/${brief.id}/content`, { data: { content: { id: brief.id, body: { dataStream: "Hello\r\n" } }, preview: "" } })).ok()).toBe(true);

  // Rename, move and star in one call; only what is named changes.
  expect(await made("drive_file_update", { id: brief.id, name: "Launch brief", folder: plans.id, starred: true }))
    .toMatchObject({ id: brief.id, name: "Launch brief", parentId: plans.id, starred: true });
  expect(await made("drive_file_update", { id: brief.id, starred: false })).toMatchObject({ name: "Launch brief", parentId: plans.id });
  expect((await catalog()).find((file) => file.id === brief.id)?.starred).toBeUndefined();
  expect(await made("drive_file_update", { id: plans.id, folder: team.id })).toMatchObject({ parentId: team.id });

  // A copy has the content of its original and sits next to it.
  const copy = await made("drive_file_copy", { id: brief.id });
  expect(copy).toMatchObject({ kind: "doc", name: "Copy of Launch brief", parentId: plans.id });
  expect(copy.id).not.toBe(brief.id);
  const copied = await request.get(`${SERVER}/workspace-api/files/${copy.id}/content`).then((response) => response.json());
  expect(copied.body.dataStream).toBe("Hello\r\n");

  // Trash takes what is inside along, and a program's list no longer shows it. Restore brings it back.
  expect((await made("drive_file_trash", { id: plans.id })).trashedAt).toBeGreaterThan(0);
  const listed = JSON.parse((await tool("drive_file_list", {})).content[0].text) as { id: string }[];
  expect(listed.map((file) => file.id)).toEqual(expect.not.arrayContaining([plans.id, brief.id, copy.id]));
  expect(listed.map((file) => file.id)).toContain(team.id);
  expect((await made("drive_file_restore", { id: plans.id })).trashedAt).toBeUndefined();
  expect((await catalog()).filter((file) => file.parentId === plans.id).map((file) => file.name).sort()).toEqual(["Copy of Launch brief", "Launch brief"]);

  // The catalog's rules hold for a program as for the page, and it is told which one.
  expect(await refusal("drive_folder_create", { name: "Nested", project: true, folder: plans.id })).toContain("A shared drive stays at the top level.");
  expect(await refusal("drive_file_update", { id: team.id, folder: plans.id })).toContain("A shared drive stays at the top level.");
  const inner = await made("drive_folder_create", { name: "Inner", folder: plans.id });
  expect(await refusal("drive_file_update", { id: plans.id, folder: inner.id })).toContain("A folder cannot be moved into itself.");
  expect(await refusal("drive_file_update", { id: brief.id, name: "   " })).toContain("A name is needed.");
  expect(await refusal("drive_file_copy", { id: plans.id })).toContain("The file is unavailable.");
  expect(await refusal("drive_file_trash", { id: "no-such-file" })).toContain("There is no such file, or it has not been shared with you.");
  expect(await refusal("drive_folder_create", { name: "Lost", folder: "no-such-folder" })).toContain("There is no such file, or it has not been shared with you.");
});

test("lets a program make documents and change what is in them, and the page shows it", async ({ page, request }) => {
  const tool = async (name: string, input: object) => (await request.post(`${SERVER}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  })).json().then((answer) => answer.result);
  const said = async (name: string, input: object) => {
    const result = await tool(name, input);
    expect(result.isError, result.content[0].text).toBeFalsy();
    return result.content[0].text as string;
  };
  const made = async (name: string, input: object) => JSON.parse(await said(name, input));
  const refusal = async (name: string, input: object) => {
    const result = await tool(name, input);
    expect(result.isError).toBe(true);
    return result.content[0].text as string;
  };

  // A spreadsheet that starts with rows. Formulas are worked out on the server, by the engine the editor uses.
  const book = await made("office_document_create", {
    kind: "sheet", name: "Budget", rows: [["Item", "Cost", "Qty", "Total"], ["Pens", 1.5, 10, "=B2*C2"], ["Cards", 4, 3, "=B3*C3"], ["Sum", null, null, "=SUM(D2:D3)"]],
  });
  expect(book).toMatchObject({ kind: "sheet", name: "Budget", parentId: null, preview: expect.stringContaining("Pens\t1.5\t10\t15") });
  expect(await made("office_sheet_read", { id: book.id })).toEqual({
    sheets: [{ name: "Sheet1", rows: 4, columns: 4 }], sheet: "Sheet1", range: "A1:D4",
    values: [["Item", "Cost", "Qty", "Total"], ["Pens", 1.5, 10, 15], ["Cards", 4, 3, 12], ["Sum", null, null, 27]],
    formulas: { D2: "=B2*C2", D3: "=B3*C3", D4: "=SUM(D2:D3)" },
  });
  // One cell changes, and what depends on it follows.
  expect((await made("office_sheet_write", { id: book.id, cell: "B2", rows: [[2]] })).values).toEqual([[2]]);
  expect((await made("office_sheet_read", { id: book.id, range: "D2:D4" })).values).toEqual([[20], [12], [32]]);
  // A sheet that is named and missing is added; true stays true, and null empties a cell.
  expect(await made("office_sheet_write", { id: book.id, sheet: "Notes", rows: [["Checked", true], ["Gone", "x"]] }))
    .toMatchObject({ sheets: [{ name: "Sheet1" }, { name: "Notes", rows: 2, columns: 2 }], range: "A1:B2", values: [["Checked", true], ["Gone", "x"]] });
  expect((await made("office_sheet_write", { id: book.id, sheet: "Notes", cell: "A2", rows: [[null]] })).values).toEqual([[null]]);
  // A column goes in, and the formulas that pointed past it point at the same cells as before.
  await made("office_sheet_reshape", { id: book.id, change: "insert_columns", at: "B" });
  expect(await made("office_sheet_read", { id: book.id })).toMatchObject({
    range: "A1:E4", values: [["Item", null, "Cost", "Qty", "Total"], ["Pens", null, 2, 10, 20], ["Cards", null, 4, 3, 12], ["Sum", null, null, null, 32]],
    formulas: { E2: "=C2*D2", E4: "=SUM(E2:E3)" },
  });
  expect(await made("office_sheet_reshape", { id: book.id, change: "rename_sheet", sheet: "Notes", name: "Remarks" })).toEqual({
    sheets: [{ name: "Sheet1", rows: 4, columns: 5 }, { name: "Remarks", rows: 2, columns: 2 }],
  });
  // Rows past the sheet's end make it longer.
  await made("office_sheet_write", { id: book.id, cell: "A1500", rows: [["far"]] });
  expect((await made("office_sheet_read", { id: book.id, range: "A1499:A1500" })).values).toEqual([[null], ["far"]]);
  const missingSheet = await tool("office_sheet_read", { id: book.id, sheet: "Nope" });
  expect(missingSheet.isError).toBe(true);
  expect(missingSheet.structuredContent).toMatchObject({
    code: "invalid_input", message: 'There is no sheet named "Nope". The sheets are: Sheet1, Remarks.',
    detail: { fields: ["sheet"], allowed: { sheet: ["Sheet1", "Remarks"] } }, hint: expect.stringContaining("`office_sheet_read`"), retryable: false,
  });
  expect(missingSheet.content[0].text).toBe(`${missingSheet.structuredContent.message}\n\nHint: ${missingSheet.structuredContent.hint}`);
  expect(await refusal("office_sheet_write", { id: book.id, cell: "nonsense", rows: [[1]] })).toContain("is not a cell");
  expect(await refusal("office_sheet_write", { id: book.id, rows: [[{ nested: 1 }]] })).toContain("A cell holds text, a number, true or false");
  expect(await refusal("office_sheet_reshape", { id: book.id, change: "delete_rows", at: 1, count: 5000 })).toContain("no rows that far out");

  // A smart doc is written from Markdown and holds native headings, lists and tables.
  const plan = await made("office_document_create", {
    kind: "smartdoc", name: "Plan", text: "# Launch plan\n\nWe ship on **Friday**.\n\n- Draft\n- Review\n\n| Item | Owner |\n| --- | --- |\n| Docs | Ada |\n",
  });
  expect(plan.preview).toBe("Launch plan\nWe ship on Friday.\nDraft\nReview\nItem\nOwner");
  expect(await said("office_doc_read", { id: plan.id })).toBe("# Launch plan\nWe ship on Friday.\nDraft\nReview\nItem\nOwner\nDocs\nAda");
  const saved = await request.get(`${SERVER}/workspace-api/files/${plan.id}/content`).then((response) => response.json());
  expect(saved.documentStyle.documentFlavor).toBe(2);
  expect(saved.body.tables).toHaveLength(1);
  expect(await said("office_doc_write", { id: plan.id, text: "## Risks\nNone yet." })).toMatch(/Ada\n## Risks\nNone yet\.$/);
  expect(await said("office_doc_write", { id: plan.id, mode: "replace", text: "# Fresh start\n\nOne line." })).toBe("# Fresh start\nOne line.");
  expect(await refusal("office_document_create", { kind: "smartdoc", name: "Bad", text: "<div>raw</div>" })).toContain("The Markdown cannot be made into a document. Line 1");

  // A paged doc takes paragraphs, and one made empty takes its first words later.
  const letter = await made("office_document_create", { kind: "doc", name: "Letter", text: "# Dear team\nThank you.\n## Next\nSee you Monday." });
  expect(await said("office_doc_read", { id: letter.id })).toBe("# Dear team\nThank you.\n## Next\nSee you Monday.");
  const blank = await made("office_document_create", { kind: "doc", name: "Blank" });
  expect(blank.savedAt).toBeUndefined();
  expect(await said("office_doc_read", { id: blank.id })).toBe("Blank is empty: nothing has been written in it yet.");
  expect(await said("office_doc_write", { id: blank.id, text: "First words." })).toBe("First words.");
  // The other editors' files can be made; a tool that works on another kind says which it works on.
  expect(await made("office_document_create", { kind: "board", name: "Ideas" })).toMatchObject({ kind: "board", name: "Ideas" });
  expect(await refusal("office_document_create", { kind: "slide", name: "Deck", rows: [[1]] })).toBe("Only a sheet starts with rows.");
  expect(await refusal("office_doc_read", { id: book.id })).toBe("Budget is a sheet file. This works on doc and smartdoc files.");
  expect(await refusal("office_sheet_read", { id: "no-such-file" })).toContain("There is no file with that id.");

  // The page opens what the program made, with the program's values in it.
  await page.goto(`/#/file/${book.id}`);
  await expect(page.getByLabel("File name")).toHaveValue("Budget");
  await expect(page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible();
  const opened = await downloadSnapshot(page);
  const first = opened.data.sheets[opened.data.sheetOrder[0]];
  expect(first.cellData[1][4]).toMatchObject({ f: "=C2*D2", v: 20 });
  expect(opened.data.sheetOrder).toHaveLength(2);

  // While the file is open here, the program writes again: it writes as a participant of the document, so the
  // change arrives in the page, and what the person types goes in beside it (AT-08).
  await made("office_sheet_write", { id: book.id, cell: "G1", rows: [["Written while it was open"]] });
  await expect.poll(async () => firstSheet(await downloadSnapshot(page))[0]?.[6]?.v, { timeout: 20_000 }).toBe("Written while it was open");
  await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Typed in the page");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await made("office_sheet_read", { id: book.id, range: "A1:G1" })).values)
    .toEqual([["Typed in the page", null, "Cost", "Qty", "Total", null, "Written while it was open"]]);
  // Opened again, it has both.
  await page.reload();
  await expect(page.getByLabel("File name")).toHaveValue("Budget");
  const again = firstSheet(await downloadSnapshot(page));
  expect([again[0][0].v, again[0][6].v]).toEqual(["Typed in the page", "Written while it was open"]);
  await expect(page.getByRole("status")).toContainText("Saved to Drive");
});

test("lists every capability on every way in, or says why it leaves one out (AGT-01)", async ({ request }) => {
  type Entry = { id: string; effect: string; idempotent: boolean; openWorld: boolean; channels: string[]; leftOut?: Record<string, string>; availability: { state: string } };
  type Tool = { name: string; annotations: Record<string, boolean> };
  const mcp = async (method: string, params: object = {}) => (await request.post(`${SERVER}/workspace-api/mcp?toolsets=all`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method, params },
  })).json();

  // Over HTTP, each capability is on HTTP, MCP, the command line and flows, or says why it is not.
  const catalog: Entry[] = await (await request.get(`${SERVER}/workspace-api/capabilities`)).json();
  const unexplained = catalog.flatMap((entry) => ["http", "mcp", "cli", "automation"]
    .filter((channel) => !entry.channels.includes(channel) && !(entry.leftOut?.[channel]?.length ?? 0)).map((channel) => `${entry.id} ${channel}`));
  expect(unexplained).toEqual([]);
  const grant = catalog.find((entry) => entry.id === "drive.access.grant")!;
  expect(grant).toMatchObject({ channels: ["http", "cli"], leftOut: { mcp: expect.stringContaining("must not share it"), automation: expect.stringContaining("must not share it") } });

  // Over MCP, each tool tells a client what it does before it is called, from its capability.
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const { result } = await mcp("tools/list", cursor ? { cursor } : {});
    tools.push(...result.tools);
    cursor = result.nextCursor;
  } while (cursor);
  expect(tools.map((tool) => tool.name)).toEqual(catalog.filter((entry) => entry.channels.includes("mcp") && entry.availability.state === "ready").map((entry) => entry.id.replaceAll(".", "_")).sort());
  for (const tool of tools) {
    const entry = catalog.find((each) => each.id.replaceAll(".", "_") === tool.name)!;
    expect(tool.annotations, tool.name).toEqual({ readOnlyHint: entry.effect === "none", destructiveHint: entry.effect === "destructive", idempotentHint: entry.idempotent, openWorldHint: entry.openWorld });
  }
  expect(tools.find((tool) => tool.name === "drive_file_list")!.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  expect(tools.find((tool) => tool.name === "automation_flow_delete")!.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  // A tool left out of MCP, called all the same, answers with the reason.
  const refused = (await mcp("tools/call", { name: "drive_access_grant", arguments: {} })).result;
  expect(refused).toMatchObject({ isError: true, content: [{ type: "text", text: `drive_access_grant is not offered to MCP clients here. ${grant.leftOut!.mcp}` }] });
});
