---
name: admin-google-chat
description: Setting up Google Chat for an organization - the Chat app in the company's Google Cloud project with its HTTP endpoint and the project number as its authentication audience, the project number entered once as the installation's credential, the request address shown after it, the service account and its JSON key, the Google Workspace customer ID, people linking their account, and turning it off or removing it. For an administrator's agent; read it before touching a Google Chat installation.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Google Chat for an organization

Open Workspace {{version}}. Use this when an administrator wants people to mention the workspace's Chat app in a Google Chat space or group chat, or write to it in a direct message, and be answered in the conversation as their own Workspace Agent working with their own access. One Chat app, configured in one Google Cloud project of the company, is one installation of one organization, and the project's number is the installation's id. Google Chat sends each message to the workspace with a token that Google Chat's own service account signs; the workspace checks it against the certificates Google publishes and answers as the app, with a service account of the same project. Nothing in Google Chat grants access here: a Google account counts only once its person linked it to their workspace account.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a key file into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:identity.platform.list` lists the chat platforms this server has. Without `googlechat` in it the Google Chat connector is not installed: stop, and tell the administrator that the deployment's features decide that. The entry names the credentials an installation needs, `projectNumber`, `serviceAccountEmail`, `privateKey` and `customerId`, and `installationFrom` `projectNumber`: the project number is entered once, as a credential, and becomes the installation's id.
- `capability:identity.platform.installation.list` lists the organization's installations: for each its `platform`, `state` (`pending`, `active`, `off`), `credentials` (each by id with whether it is a secret and whether it is `set`; those that are no secrets with their `value`), `botUserId`, `verifiedAt` (the first event Google Chat delivered with a valid token), `reason` and `revokedAt`, its `requestUrl` once the project number is entered, and its `manifest`. An installation for the same project is continued, never made twice.
- A refusal `not_configured` that names `WORKSPACE_URL` means the workspace has no public HTTPS address: Google Chat cannot reach it. That is the deployment's variable `WORKSPACE_URL`; the administrator of the server sets it and restarts.
- Google Chat sends each event with a bearer token in its `Authorization` header, and that token is what proves the event came from Google. Ask the administrator of the server to make sure the reverse proxy or load balancer in front of the workspace does not log the `Authorization` header of requests to `/workspace-api/chat-platforms/`: a logged token could be replayed with another message for as long as it lasts (about an hour). You cannot check this: say that it is their word.
- The company must use Google Workspace: a Chat app is configured in a Google Cloud project, and people without a Google Workspace account are not served.

## Steps

1. Ask for the app's name, if they want one other than the default (Google Chat shows at most 25 characters of it). Do not ask for an installation id: on Google Chat it is the project number.
2. Create the installation: `capability:identity.platform.installation.create` with `platform` `googlechat` and `appName`, and no `installation` and no `botUserId` (both are refused here). The answer holds the `manifest`: `googleCloud` (the console, the Google Chat API, the Chat API configuration to enter, the service account) and where each credential is read. Its `connection` has no `httpEndpointUrl` yet; the installation is `pending`.
3. The administrator chooses or creates the Google Cloud project (Outside the workspace, step 1) and reads its **project number** and the company's **customer ID** (Outside, step 2). Neither is a secret: they may tell them to you, or type them into Admin › Apps › Chat platforms › the installation › Credentials themselves. If they tell them to you, enter them with `capability:identity.platform.installation.update`, its `id` and `credentials` `{ "projectNumber": "<the project number>", "customerId": "<the customer ID>" }`, and nothing else in `credentials`.
4. Read `capability:identity.platform.installation.list`: the installation now has a `requestUrl`, `https://<the workspace's address>/workspace-api/chat-platforms/googlechat/<project number>/events`, and its manifest's `connection` names it as `httpEndpointUrl`. Give the address to the administrator exactly as answered; Admin shows the same as **Request address**.
5. The administrator creates the service account and its JSON key (Outside, step 3). The service account's address is no secret: they may tell it to you, and you enter it as `serviceAccountEmail` as in step 3. The key file is: they paste its whole content into Admin, **Service account key (JSON)**, then choose **Save credentials**. With the address and the key set, the workspace asks Google for the app's bearer: `botUserId` becomes `users/app` and `state` `active`. A key Google refuses is not kept.
6. The administrator configures the Chat app (Outside, step 4), with the request address as its HTTP endpoint and **Project Number** as its authentication audience.
7. Tell the administrator how people start: add the app to a space or a group chat and mention it, or find it and write to it in a direct message. The first time, the app answers the person alone, in a private message only they see, with a link that works once for `setting:identity.platform.linkLifetimeMinutes` minutes (10 unless changed): they sign in to the workspace, review the two accounts and confirm. From then on their mentions are answered in the thread that asked.
8. Tell the administrator what people will see: because Google Chat's token proves where an event came from but not who wrote the message in it, anything a person's agent would change, send or delete for a mention in Google Chat waits for that person's own yes on the task page in the workspace, whatever their agent's rules allow; reading and answering in the thread does not wait. A mention from someone Google Chat does not place in the space makes nothing.

Never pass `privateKey` to `capability:identity.platform.installation.update`: it is the administrator's, in Admin. Use the capability yourself only for the project number, the service account's address, the customer ID and `state`.

**A weekly report in a space**, where the organization wants one: `capability:identity.platform.schedule.add` with the installation's id, the `conversation` (the space's name, `spaces/…`, as a mention there was kept under), `kind` `weekly_report`, the organization's service account that writes it (never a person: scheduled work runs as the organization), the `sourceId` of the Drive folder or shared drive whose weekly changes it reports, which that service account must be able to read, and a `schedule` with its `start` and `recurrence` `FREQ=WEEKLY` (the organization's zone unless `timeZone` names one). `capability:identity.platform.schedule.list` lists an installation's schedules; `capability:identity.platform.schedule.remove` stops one. The Chat app must be a member of that space.

## Outside the workspace

In the Google Cloud console, `https://console.cloud.google.com` (the manifest's `googleCloud.console`), signed in as someone who may configure the company's project, and in the Google Admin console. The pages are named as Google's documentation names them; their exact titles may differ.

1. Choose or create a Google Cloud project in the company's Google Cloud organization, and enable the **Google Chat API** in it.
2. Read the **Project number** on the project's dashboard or under **IAM & Admin** › **Settings**. In the Google Admin console, read the **Customer ID** under **Account** › **Account settings**. Give both as step 3 above says.
3. Under **IAM & Admin** › **Service accounts**, create a service account; it needs no role. Under its **Keys**, add a key of type **JSON**: Google downloads the key file once. Give its address (the service account's email) as step 5 says, and paste the whole key file into Admin › Apps › Chat platforms › the installation › Credentials › **Service account key (JSON)**, then **Save credentials**. Delete the downloaded file afterwards. An organization policy may forbid service account keys (`iam.disableServiceAccountKeyCreation`); then a Google Cloud administrator allows them for this project.
4. Open the Google Chat API's **Configuration** page. Clear **Build this Chat app as a Google Workspace add-on** and confirm with **Disable**. Fill **App name**, optionally **Avatar URL**, and **Description** (the manifest's `chatApiConfiguration`). Turn on **Enable interactive features**, select **Join spaces and group conversations**, and under **Connection settings** select **HTTP endpoint URL**, enter the request address, and choose **Project Number** as the **Authentication Audience**. Under **Visibility**, make the app available to the people and groups who will use it. Save.

## Verify

- `capability:identity.platform.installation.list`: `state` `active`, all four credentials `set`, a `botUserId` of `users/app`, and after the first message a `verifiedAt`. Admin shows the same as **Receiving**; **Waiting for the platform's first request** means Google Chat has not delivered an event with a valid token yet.
- A real mention is the only full test: ask the administrator to add the app to a space, mention it and link their account. `capability:identity.platform.link.admin.list` then lists their Google user (`users/` and a number) among the linked speakers, with when the link was last used.
- You cannot see Google's side. Say that the project, the Chat API's configuration, the service account and its key, and the app's visibility are the administrator's word. No real Google Workspace has answered this connector yet (the connector's design, `connectors/google-chat/DESIGN.md`, lists what is open): say so if something behaves otherwise than written here.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `invalid_input` on create: the platform takes the installation id from the credential projectNumber | An `installation` was given. Leave it out; the project number is entered with the credentials |
| `invalid_input`: the project number cannot be an installation id, or saving is refused as unidentified | The project number is not the number (digits only) but the project's id or name; or the key is not the service account's JSON key, or names another address than `serviceAccountEmail`. Copy them again |
| `conflict` when the project number is entered | Another installation, in this or another organization, already has that project. Read the list; continue the one there |
| `state` `off`, `reason` `revoked`, a `revokedAt`, and the key no longer set | Google refused the service account's signed request: a deleted or disabled key or service account, or a key of another account. The administrator makes a new key, pastes it, then turns the installation on |
| `state` stays `pending` with all four set | Google was busy when the workspace asked for the bearer; it asks again by itself. Read again in a minute |
| No `verifiedAt` after a mention | The HTTP endpoint is not the request address, the authentication audience is not **Project Number**, the app is built as a Google Workspace add-on, the installation is `off`, or the space belongs to another Google Workspace customer than the customer ID, which is refused on purpose |
| A mention is kept as `not_a_member` | Google Chat said the person is not a member of that space. A message that names someone the platform does not place there makes nothing, on purpose |
| A mention is kept as `outside_installation` | The person has no Google Workspace account (a personal Google account in a space that allows external people) |
| A mention gets no answer | The app is not in that space; the message does not mention the app (in a space or group chat only mentions reach it); or the person has not linked their account and missed the private message with the link: they mention the app again |
| `forbidden` | The caller is not an owner or administrator of the organization |

Files in an answer are not sent on Google Chat yet (`files` is false in `capability:identity.platform.list`). Messages and the text of their mentions are kept `setting:identity.platform.deliveryRetentionDays` days (7 unless changed).

## Undo

- Pause: `capability:identity.platform.installation.update` with `state` `off`. Its address stops accepting Google Chat's events; credentials and links stay. `state` `on` resumes it.
- Remove: `capability:identity.platform.installation.remove` deletes the installation, its credentials and its saved deliveries for good. Ask first. The Chat API's configuration, the service account and its key are removed by the administrator in the Google Cloud console.
- One person's link: they remove it themselves with `capability:identity.platform.link.remove`; `capability:identity.platform.link.list` shows them their own.
- A weekly report: `capability:identity.platform.schedule.remove` stops its future occurrences; reports already posted stay. Ask first.
