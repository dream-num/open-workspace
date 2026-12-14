# Work with your agent in Meet

## Prepare for a meeting

Open your Workspace Agent and enable **Prepare my meetings**. About thirty minutes before an event you organize or attend, open the event in Calendar and follow the private preparation link. The editable document in your Drive brings together the agenda, linked materials, relevant decisions and open tasks you can read. Each item links to its source. If the meeting moves, its Calendar link opens the new brief when it is ready. Your administrator can limit this option for your organization or group.

## Set up the workspace

In Admin › Apps › AI models, connect the organization's provider. Assign a chat model that can call tools to the Workspace Agent and a speech recognition model to Copilot voice input. Enable the appropriate features. A text model alone cannot hear the meeting. Calls also need the workspace media service.

For a transcript and cited minutes, configure the recording and speech services, permit meeting recordings, and enable the meeting transcription and minutes features. Administrators can set **Transcribe recordings** to start after a completed recording and **Automatically take meeting notes** to generate notes for the organizer. Accepting partial recordings is a separate choice. See the [recording module](../../modules/recording/README.md) and [meeting transcripts](../../modules/transcription/README.md).

## Prepare a meeting and its follow-up

In **Flows › Discover**, choose the work you want your agent to start on its own and turn on the corresponding template.

| Template | What you receive |
| --- | --- |
| Prepare an agenda for a meeting I organize | Create a Calendar event, invite guests and put the goal in its description. The agent prepares an agenda from the event and asks you to save it to your private Drive. |
| Review calendar time for my meeting actions | After minutes are ready, the agent proposes a free slot during your working hours for a dated action. Approve the private booking from the notification. If that time has gone, the decision tells you to choose another. |
| Review a follow-up email from my meeting | Review the text from your minutes and the destination mailbox. Approval saves a draft without recipients. Tell your agent who should receive it and review the recipients before delivery. |

For a recurring organization goal, choose **Review a weekly space announcement** in Flows. Set the goal, schedule and destination. In **Run for organization**, an administrator selects the service account and the employee who will review its tasks. Choose **Use organization administrators** to return decisions to the organization's current administrators. They also take over if the appointed employee leaves. Changing the assignment invalidates an unused approval.

The same rule applies to a goal addressed to the organization agent in a shared Chat space. The reviewer sees the proposed announcement and its destination before approving. Sending mail or changing a calendar requires the workflow's service account to have access to that mailbox or calendar. A personal meeting request goes to the employee's own agent. [Chat administrator guide](../../modules/chat/skills/admin-chat/SKILL.md#approve-an-organizations-announcements)

## Give the agent a task during the meeting

1. Join Meet as an employee, enable your microphone, and select **Let my agent listen to my microphone**. The listening indicator shows your agent's name. While it is on, the workspace speech provider transcribes speech from that microphone.
2. Address your agent at the start of an utterance or after a pause between clauses, then say the request. For example, “Mochi, schedule a private budget review for me on Thursday from 10 to 10:30.” You can also say the name and start the instruction within ten seconds.
3. Select **Open your private agent chat** to read the answer or decide a request. A connected Calendar or mailbox and the employee's usual permissions are required for actions in those apps. When an action asks for confirmation, check the participants or recipients and the proposed change before approving.
4. Select **Stop my agent listening** to keep talking in Meet. Muting the meeting microphone or leaving the call also ends listening. People can each enable their own assistant. Speech from other participants' remote audio tracks does not go into your agent conversation.

To give an **organization agent** a task, open **In-call messages → Open workspace Chat**. Meet stays open in its tab. Choose the shared space, type `@` and select the **Organization’s agent** offered there. Check the space name and your instruction, then send. Only the message you compose in the space is shared. The assigned task owner or, when no one is assigned, an organization administrator reviews the proposed announcement before publication.

## Ask the organization agent about shared files

In **Admin → Workspace Agent → Organization agents**, select the service account to give it a name, face and writing style. Selecting a Chat space adds a link on the company home for employees who can ask that agent in its approved space. Select **No company home link** to remove the entry. The space's mention picker, question dialog, announcements and approval requests show its chosen face. Reopening a request shows the current name and face.

To ask a question in the shared space, open **More options → Ask [agent name] about shared files**. The answer is private to you and links to the source files with quoted passages. Share a Drive file in that space and grant its service account read access before asking. The current members must also be able to open it. Removing a share takes effect on the next question and on an answer still being prepared.

## Send your agent from reminders or incoming calls (dual-gated)

When an administrator enables attending agents (`Admin › Apps › Meet`) **and** the organization has configured at least one AI model (`Admin › Apps › AI models`), two additional quick-delegate controls appear automatically:

1. **Calendar meeting reminders:** the reminder attention card offers **Send [agent] to attend**, delegating your personal Workspace Agent straight into the linked meeting.
2. **Incoming call ringing:** the incoming-call overlay (`Ringer`) offers **Send [agent] to attend** (`meet.call.answer.agent`), appointing your personal Workspace Agent into the incoming call and dismissing your personal ring across endpoints **without interrupting any other call you are already in**.

If either the admin toggle is disabled or no AI model is configured, both controls stay hidden and `meet.call.answer.agent` fails closed (`forbidden` or `not_configured`). After the call ends, the agent delivers private notes to you and—when the meeting is bound to an active **Decision Goal**—records an `attending_agent_recap` finding on the Goal's Decision Advisor panel.

## Find the result after the meeting

To let a task owner follow a meeting action back to the original words, open the finished minutes and select **Share meeting evidence**. Choose the employee, check their name and select **Share with**. This shares the whole recording, transcript and minutes. The task owner can then choose **Open where it came from** in Tasks and play the cited passage. To withdraw the direct viewer grants, return to the same control, choose the employee and select **Remove viewer access**.

When private minutes finish and the organizer's proactive agent is enabled, the agent delivers a notice to its private Chat during working hours. Open the notice to see current decisions and actions and follow **Open recording, transcript and minutes** back to the source. Current access is checked again. The private Chat fetches the existing minutes without another summarization call.

In the transcript, select a passage's time to hear the original audio. Speaker evidence comes from the recorded microphone tracks and corrections recorded by an editor. A shared microphone can leave a speaker uncertain. Keep unknown owners and deadlines open until confirmed. In the minutes reader, expand **Uncited transcript passages** to review other spoken passages and select their times to listen. **Create private Doc** opens the cited output as an editable Smart Doc.

For a decision tracker, presentation or diagram, ask for the desired file and audience. An agent can create a Sheet with owners and dates, a slide deck with source notes, or a Board with linked decisions and actions. Ask it to include transcript times and link the saved file. The employee's Drive permissions govern delivery and later access.

## Decide what happens to a meeting commitment

Suppose Bob promises a report by Friday. With the meeting action Flow enabled, Bob gets one proposal in Tasks. He can check the cited words, change the title, pass it to a colleague or dismiss it. An action with no named owner goes to the organizer for a decision. Bob can confirm the report and reserve Thursday afternoon to work on it. Friday remains the deadline.

Bob can ask his personal agent to prepare a draft from the confirmed task. He opens the editable document from the task, checks the figures and can edit the document or return it with specific feedback. Once satisfied, he accepts the result and marks the task complete.

In **Flows › Discover**, an administrator chooses **Review delivery of a meeting report**, enables it with the organization agent and reviewer, and shares the flow with Bob as a viewer. From his accepted task, Bob selects **Request delivery of this version**. He can also choose **Share a report with** the named agent in **My flows**. He checks the report text and grants viewer access to that agent.

Bob selects the authorized sending address, enters the recipient and subject, and chooses **Request delivery**. The page names the reviewer. If the text has changed since Bob accepted it, he must review the new version. The reviewer sees the sender, recipients, subject and full text. Approval binds that exact message. A new assignment before delivery requires a fresh decision. The current organization administrators take over when the reviewer position is vacant.

Releasing the report requires Bob's own session and permission to share the document. For a connected application sending from an employee's mailbox, a policy exception goes to the administrator named by the rule. The mailbox holder then reviews the actual email in Requests.

| When you ask your secretary for help | A decision you can keep for yourself |
| --- | --- |
| Before a meeting | Choose when to prepare a brief, which shared material to use and whether to send the brief to attendees. |
| When time is short | Decide which commitment takes priority, whether to move a private work block and whether other attendees should receive an invitation. |
| When a report cites a meeting | Choose who may see the finished report and whether anyone also needs the recording, transcript and minutes. |
| When a decision creates more work | Ask for the next action, proposed owner and deadline. Confirm those details before assigning it to another person. |
| When someone owes a reply | Review the latest message and choose whether to wait, send a private reminder or contact another person. |
