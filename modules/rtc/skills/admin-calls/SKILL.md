---
name: admin-calls
description: Setting up calls and meetings so that they carry audio and video - the optional media service and its secret, the join grant key, the media ports, STUN and TURN for networks that block media, the region the media runs in, recording with the optional recorder, transcripts of recordings, and the deployment's own check of all of it. For an administrator's agent; read it before advising on any WORKSPACE_RTC_ or WORKSPACE_RECORDING_ variable.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Calls, media and recording

Open Workspace {{version}}. Use this when calls have no audio or video, when some people cannot connect from their network, when recording is to be turned on, or when calls are set up for the first time. Without a media service people still join calls and see who is there, and the page says that audio and video are unavailable. The media service, the recorder and TURN are services of their own beside the workspace, never part of its main install.

Almost everything here is the **deployment's**: `WORKSPACE_` variables of the server and of the services, set on their machines and read at start. The organization's own choices are few and are settings in Admin › Apps › Calls. You read the checks and explain; the administrator of the machines acts.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:rtc.deployment.check` is the deployment's own check, the same as Admin › Apps › Calls shows. Each check has an id, says `ok`, `degraded` or `failed`, and says whether it only changes what people get or stops work:
  - `provider`: what carries calls' media;
  - `media`: whether the media service answers, signed with the workspace's secret, and speaks the workspace's protocol;
  - `grantKey`: the key join grants are signed with;
  - `region`: the media service's declared region against the organization's residency policy;
  - `network`: where browsers reach the media ports;
  - `lease`: whether the media service stops a device's media when the workspace stops renewing it;
  - `turn`: the STUN and TURN servers set;
  - `relay`: each of them asked over UDP, TCP or TLS as a browser would, with a TURN credential made as a device's is.
  It never answers the media service's address or a secret.
- `capability:rtc.service.get` says what calls can do for the organization now: whether a call joined now would carry audio and video and why not, whether STUN and TURN are given to devices, and the defaults for new calls.
- `capability:rtc.network.check` prepares a per-device pre-call network check with bounded short-lived HMAC-SHA1 ICE credentials and reports whether UDP, TCP and TLS port-443 TURN relays are ready.
- `capability:rtc.turn.test` probes configured or candidate STUN/TURN/TURNS addresses over UDP, TCP and TLS (reporting port-443 readiness and latency) while enforcing SSRF safety checks and never exposing the shared TURN secret.
- `capability:admin.setting.list` with scope `deployment` for the `rtc.` and `recording.` settings; each secret only as set or not.

## Steps

### Audio and video

1. The administrator runs a media service (Outside the workspace, 1): the project's own, on mediasoup, or any that speaks the workspace's media protocol.
2. On the workspace's machine: `setting:rtc.mediaUrl` (`WORKSPACE_RTC_MEDIA_URL`), the service's private address; `setting:rtc.mediaSecret` (`WORKSPACE_RTC_MEDIA_SECRET`), a secret of at least 32 bytes that both sides have; `setting:rtc.grantKey` (`WORKSPACE_RTC_GRANT_KEY`), the key every workspace machine signs and checks join grants with. `setting:rtc.provider` names the implementation that carries the media, `mediasoup` unless another is registered. The two secrets are made and typed by the administrator on the machines, the same media secret on both sides. Restart the workspace.
3. `WORKSPACE_RTC_MEDIA_REGION`: the region the media service runs in, by its id in Admin › Account › Data regions. Left empty, an organization whose policy limits where its data is processed has calls without audio or video.
4. Read `capability:rtc.deployment.check`: `media`, `grantKey`, `network` and `lease` should be `ok`.

### Media machines in one cluster

For a cluster in a single media region, use `setting:rtc.mediaCluster` (`WORKSPACE_RTC_MEDIA_CLUSTER=true`) on every API and worker. This replaces single-address routing. Finish existing calls before changing modes. Keep the grant key on the workspace machines and provision the shared media secret on each SFU. Join each media machine with the media role alone, then run the workspace agent with its node file beside the loopback media service. Check the roster and run `capability:rtc.deployment.check` before admitting calls. The check describes one eligible machine. Test the announced media ports of every machine directly. Adding machines distributes rooms. One room still uses one media machine.

### Networks that block media: STUN and TURN

1. The administrator runs the optional TURN service ([services/turn](../../../../services/turn/README.md), `compose.turn.yaml`) or another `coturn` deployment (Outside, 2).
2. On the workspace's machine: `setting:rtc.turnUrls` (`WORKSPACE_RTC_TURN_URLS`), the addresses by commas, such as `stun:stun.example.com:3478` and `turns:turn.example.com:443?transport=tcp`; `setting:rtc.turnSecret` (`WORKSPACE_RTC_TURN_SECRET`), the secret the TURN server shares, from which each device gets a short-lived credential of its own (`setting:rtc.turnCredentialSeconds`, a day unless changed). Restart, or configure them live in **Admin › Apps › Calls › Call relays**.
3. Run `capability:rtc.turn.test` and read `turn` and `relay` in `capability:rtc.deployment.check`. Offer TURN over TCP and TLS on port 443 (`turns:<host>:443?transport=tcp`) besides UDP: a network that lets only port 443 out cannot use a relay set over UDP or port 3478 alone.

### Recording

1. The administrator runs a recorder (Outside, 3) and allows its receiving address at the media service.
2. On the workspace's machine: `setting:recording.recorderUrl` (`WORKSPACE_RECORDING_URL`), the recorder's private address; `setting:recording.recorderSecret` (`WORKSPACE_RECORDING_SECRET`), at least 32 bytes, shared with the recorder, typed by the administrator on the machines; `WORKSPACE_RECORDING_REGION`, where it runs; and `setting:recording.exitAddresses` (`WORKSPACE_RECORDING_EXIT_ADDRESSES`), the addresses a recorder may ask tracks to be sent to. Restart.
3. `setting:recording.allowed`: whether an authorized host may record. It is a limit: off unless the deployment turns it on (`WORKSPACE_RECORDING_ALLOWED=true`), and an organization may turn it off for itself, never on beyond the deployment. Ask first: from then on calls may be recorded, and everyone in a recorded call sees that it is.
4. `setting:recording.retentionDays`: the most days a recording is kept; an organization may shorten the deployment's limit.
5. `setting:recording.transcription`: whether a transcript is made by itself once a recording ends: `off`, `ready` (after a complete recording) or `ready-or-partial`. Nothing starts by itself unless an administrator says so; where no transcript can be made, the recording says `not_configured` and stays as it is.

6. `setting:recording.autoStart` starts tracks on the first media-enabled Meet host or co-host admission. The recording indicator is visible to participants. A host can stop it. Joining again leaves it stopped.
7. `setting:recording.quality` chooses the organization's default shared-screen and video recording quality: `standard` (720p), `high` (1080p) or `screen_hd` (high-detail shared screen). Hosts can override this per recording or per meeting auto-capture profile.
8. `setting:transcription.fileInDrive` automatically saves an organizer's finished automatic meeting transcript as a Drive document in their Meet Recordings folder.
9. `setting:minutes.automatic` requests a private cited draft after the organizer's automatic transcript finishes. Enable Meeting minutes for the organization and select a structured-output model. With Drive and Office installed, the organizer receives an editable Smart Doc in My Drive. Both automatic settings default to off.

### Live captions

1. The administrator runs the call voice service (Outside, 4) and allows its receiving address at the media service.
2. On the workspace's machine: `setting:rtc.callVoiceUrl` (`WORKSPACE_RTC_CALL_VOICE_URL`), the service's private address, `https` or `http` on a loopback address since its stream carries what people say; `setting:rtc.callVoiceSecret` (`WORKSPACE_RTC_CALL_VOICE_SECRET`), at least 32 bytes, shared with the service, typed by the administrator on the machines; `setting:rtc.callVoiceAddresses` (`WORKSPACE_RTC_CALL_VOICE_ADDRESSES`), where the media service may send microphones to be heard, the same addresses as the media service's `WORKSPACE_RTC_EXIT_ADDRESSES` allows for it.
3. In Admin › Apps › AI models, turn the feature **Live captions in calls** on with a speech model. Ask first: from then on a person in a call may turn captions on for themselves, and while anyone does, every unmuted microphone of that call is sent to that model. A model that gives words as audio arrives needs a connection whose concurrency is at least twice the microphones of the largest call, since one organization takes half of it; otherwise captions are refused for that call with the reason.

### Limits and times, the deployment's

Leave them as they are unless a check or the administrator's measurements say otherwise; each is a `WORKSPACE_` variable read at the next start:

- `setting:rtc.mediaTimeoutSeconds` (5): how long the workspace waits for the media service before asking what became of a request; `setting:recording.recorderTimeoutSeconds` (10), the same for the recorder.
- `setting:rtc.signalingBurst` (120) and `setting:rtc.signalingPerSecond` (20): how many signaling requests one device may send at once and then each second. Joining a call of sixteen takes about sixty: raise the burst only for larger calls.
- `setting:rtc.mediaLeaseSeconds` (5): how long the media service lets a device's media go on without the workspace renewing it, the longest a removal takes to stop media when the workspace cannot reach the service.
- `setting:rtc.reconnectGraceSeconds` (30): how long a device whose connection dropped keeps its place in a call.
- `setting:rtc.voiceLeaseSeconds` (6, from 3 to 7): how long the worker that holds an agent in a call keeps it without renewing; it renews three times a lease. Another worker takes the agent over within a lease and a renewal, 8 seconds at the default, and the agent's tile shows reconnecting meanwhile. Each call an agent is in costs one small write to the database per renewal. It takes effect at the next start.
- `setting:rtc.joinGrantSeconds` (60): how long a join grant stays valid.

### The organization's own choices

`setting:rtc.screenSharing`: who may share a screen in a call that starts, `everyone` or only its `hosts`. `setting:rtc.maxCallDurationMinutes` (1440): maximum duration of a single meeting call in minutes, up to 24 hours; active calls reaching the limit end cleanly. `setting:meet.defaultAccess`: who joins a new meeting without a host letting them in, `open`, `trusted` or `restricted`. `setting:meet.guests`: whether the organization's guests may ask to join its meetings. `setting:meet.mediaApiAccess` (true): whether authorized programs may read meeting media metadata, recordings and transcripts via `capability:meet.media.get`, `capability:meet.media.recording.get` and `capability:meet.media.transcript.get` over HTTP, MCP and CLI (audited and enforcing per-artifact permissions). `setting:meet.presentationThrottleMs`: minimum interval in milliseconds between presenter view operations of the same type sent to followers (default 200 ms, matching Univer's `SAME_OPERATION_SHARE_INTERVAL`). `setting:meet.agentHosting`: whether a meeting's host may appoint their own Workspace Agent to host it; turned off, nobody appoints one and the page says why. `setting:meet.agentHostingMinutes` (1440): how long such an appointment lasts at the most; it ends with its call. `setting:meet.agentAttending`: whether invited organization members may send their Workspace Agent to attend a meeting for them; turned off, nobody can send an attending agent even when a host allows it. `setting:meet.agentHearing`: whether a meeting's host may turn on room hearing for an appointed agent. `setting:meet.agentHearingWithGuests`: whether an appointed agent may hear a meeting while a guest is present. `setting:meet.agendaWarningPercent` (80): percentage of an agenda item's time budget at which the hosting agent gives a time warning. `setting:meet.agendaClosingMinutes` (5): minutes before a meeting's scheduled end when the hosting agent moves to closing. `setting:meet.agendaOffTopicSeconds` (120): seconds of off-topic discussion before the hosting agent offers to park the point. `setting:meet.actionFollowUpDays` (30): days after an action item's due date (or meeting end when undated) that the hosting agent keeps following it before stopping automatically. `setting:meet.actionReminderLeadHours` (24): hours before an action item's due date when the hosting agent sends a private pre-due reminder to its owner.

## Outside the workspace

1. **The media service**, on a machine whose media ports people's devices can reach: started with the same `WORKSPACE_RTC_MEDIA_SECRET`; `WORKSPACE_RTC_ANNOUNCED_ADDRESS` set to the public address browsers reach it at; its media ports (`WORKSPACE_RTC_PORTS`, 44000 and one more per worker unless changed) open in the firewall for UDP first and TCP as the fallback; its control port (3030) on the private network only, reachable by nothing but the workspace.
2. **A TURN server**, such as coturn, with `use-auth-secret` and the same secret as `static-auth-secret`; reachable from the internet, on 443 over TLS for the strictest networks; its name in DNS and a certificate for it.
3. **The recorder**, with `ffmpeg` and `ffprobe`, started with the same `WORKSPACE_RECORDING_SECRET`; its receiving address in the workspace's `setting:recording.exitAddresses` and in the media service's `WORKSPACE_RTC_EXIT_ADDRESSES`; its UDP ports reachable from the media service only.
4. **The call voice service** ([services/call-voice](../../../../services/call-voice/README.md)), started with the same `WORKSPACE_RTC_CALL_VOICE_SECRET`; its receiving address (`WORKSPACE_CALL_VOICE_RECEIVE_IP`) in the workspace's `setting:rtc.callVoiceAddresses` and in the media service's `WORKSPACE_RTC_EXIT_ADDRESSES`; its UDP ports (`WORKSPACE_CALL_VOICE_PORTS`) reachable from the media service only.
5. **On each machine**: the variables and the restarts. The secrets are made there, for example with `openssl rand -base64 32`, and never shown here.

## Configure an installed TURN service

A deployment administrator can open **Admin › Apps › Calls › Call relays**, enter one STUN or TURN URL per line, supply the shared TURN key and choose its lifetime in seconds. Save and check tests the configured endpoints. A new TURN host requires its key. An organization administrator can read the existing deployment checks. The administrative capabilities are `capability:rtc.relay.get` and `capability:rtc.relay.update`. Read the saved versions before changing the profile. **Use host settings** restores the deployment file or environment. Devices receive short-lived credentials.

## Verify

- `capability:rtc.deployment.check`: read every check to the administrator with its state and its sentence. `degraded` on `turn` alone means calls work except from networks that block UDP.
- `capability:rtc.service.get`: a call joined now would carry audio and video.
- A real call between two people on different networks, one of them on a restrictive one. Only people can do that; say whether it was done.
- Recording: a host starts and stops one in a call, and it becomes `ready`. Say if nobody tried.

## When it fails

| The check says | What it means, and what to do |
| --- | --- |
| `media` degraded: no media service is set | `WORKSPACE_RTC_MEDIA_URL` and its secret are missing: calls ring and people join, without audio or video |
| `media` failed: the secret is missing or too short | `WORKSPACE_RTC_MEDIA_SECRET` needs at least 32 bytes |
| `media` failed: the media service refused the workspace's secret | The two sides hold different secrets: set the same one on both and restart both |
| `media` failed: it did not answer in time | The address is wrong, the service is down, or a firewall is between them |
| `media` failed: it speaks another protocol | The media service and the workspace are of different releases: upgrade the older |
| `region` degraded or failed | The media service's region is not declared, or the organization's policy does not allow processing there (`admin-regions`) |
| `network` degraded: it announces an address only its own network reaches | Set `WORKSPACE_RTC_ANNOUNCED_ADDRESS` to its public address and open the ports the check names |
| `lease` degraded | The media service does not enforce the lease: someone removed keeps audio and video until the workspace reaches it again. A property of that service |
| `turn` failed: TURN servers are set without the secret | Set `WORKSPACE_RTC_TURN_SECRET`, the same as the TURN server's |
| `relay` degraded or failed, with each address and what it answered | That address is blocked, down, or refuses the credential: the sentence says which |
| Recording says it is not configured | `WORKSPACE_RECORDING_URL` is not set. Calls go on |

## Undo

- Unsetting `WORKSPACE_RTC_MEDIA_URL` and restarting takes audio and video away again; calls still ring.
- `setting:recording.allowed` off for the organization stops new recordings; recordings made stay where they are, under their owners.
- `setting:recording.transcription` to `off` makes no further transcripts by itself.

The deployment's `setting:rtc.meetingParticipants` (`WORKSPACE_RTC_MEETING_PARTICIPANTS`) limits distinct people per meeting, including reconnecting participants. It accepts 2 through 2,000 and defaults to 16. Require a distributed real-media rehearsal before advertising a 2,000-person meeting. Size it against the number of media workers, the actual publishers and the tracks each listener receives. An extra device of someone already present uses the same place.
