import { useCallback, useEffect, useState } from "react";
import { attentionCardHost } from "@open-workspace/client-core/attention";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { MeetingMinutesPostView } from "@open-workspace/core/call-after-meeting";
import { conversationRoute } from "@open-workspace/core/navigation";
import { MEET_EVENTS, type MeetingView } from "./common";

/*
 * After-the-meeting host controls (MA9; AGH-180, HAT-61, Owner Decision #10):
 * - Link or unlink the meeting's Chat conversation/space.
 * - Choose whether minutes post directly (default) or wait for the host's review ("Show me minutes before posting").
 * - Choose conversation members' access on the posted minutes card ("Can view" default, or "Can edit").
 * - When minutes are waiting for host review, show the approval button to post them once as the host's agent.
 */

interface ChatConversationOption {
  id: string;
  kind: "direct" | "group" | "space";
  name?: string;
  encrypted?: boolean;
}

export function AfterMeetingControls({
  meeting,
  call,
  delegationRevision,
  onMeetingChanged,
}: {
  meeting: MeetingView;
  call?: string;
  delegationRevision?: number;
  onMeetingChanged?: (next: MeetingView) => void;
}) {
  const t = useT();
  const [conversations, setConversations] = useState<ChatConversationOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    let active = true;
    void callCapability<ChatConversationOption[]>("chat.conversation.list", {})
      .then(
        (result) => {
          if (active) setConversations(result.filter((item) => !item.encrypted));
        },
        () => {
          if (active) setConversations([]);
        },
      );
    return () => { active = false; };
  }, []);

  if (meeting.you !== "host") return null;

  const reviewBeforePost = Boolean(meeting.postMinutes?.reviewBeforePost);
  const share = meeting.postMinutes?.share ?? "viewer";
  const linkedId = meeting.conversation?.id ?? "";

  const updateMeeting = async (patch: Record<string, unknown>, agentPatch?: Record<string, unknown>) => {
    setProblem(undefined);
    setBusy(true);
    try {
      const updated = await callCapability<{ meeting: MeetingView }>("meet.meeting.update", {
        meeting: meeting.id,
        expectedRevision: meeting.revision,
        ...patch,
      });
      if (call && delegationRevision !== undefined && agentPatch) {
        await callCapability("meet.agent.update", {
          call,
          revision: delegationRevision,
          ...agentPatch,
        }).catch(() => undefined);
      }
      onMeetingChanged?.(updated.meeting);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mam-panel" aria-labelledby="mam-heading" data-testid="after-meeting-controls">
      <h3 id="mam-heading" className={call ? undefined : "sr-only"}>{t("meet.afterMeeting.title")}</h3>
      <label className="mam-field">
        <span>{t("meet.afterMeeting.conversation")}</span>
        <SelectControl
          aria-label={t("meet.afterMeeting.conversation")}
          data-testid="after-meeting-conversation"
          value={linkedId}
          disabled={busy}
          onChange={(event) => {
            const nextId = event.target.value;
            if (nextId) void updateMeeting({ conversation: { id: nextId } });
            else void updateMeeting({ clearConversation: true });
          }}
        >
          <option value="">{t("meet.afterMeeting.noConversation")}</option>
          {conversations.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name || item.id}
            </option>
          ))}
        </SelectControl>
      </label>

      <label className="mh-toggle">
        <span>{t("meet.afterMeeting.reviewBeforePost")}</span>
        <input
          type="checkbox"
          role="switch"
          data-testid="after-meeting-review-toggle"
          checked={reviewBeforePost}
          disabled={busy}
          aria-label={t("meet.afterMeeting.reviewBeforePost")}
          onChange={(event) => {
            const next = event.target.checked;
            void updateMeeting(
              { postMinutes: { reviewBeforePost: next, share } },
              { reviewBeforePost: next, minutesShare: share },
            );
          }}
        />
      </label>
      <p className="mh-hint">{t("meet.afterMeeting.reviewHint")}</p>

      <label className="mam-field">
        <span>{t("meet.afterMeeting.shareAccess")}</span>
        <SelectControl
          aria-label={t("meet.afterMeeting.shareAccess")}
          data-testid="after-meeting-share-select"
          value={share}
          disabled={busy}
          onChange={(event) => {
            const nextShare = event.target.value === "editor" || event.target.value === "commenter" ? event.target.value : "viewer";
            void updateMeeting(
              { postMinutes: { reviewBeforePost, share: nextShare } },
              { reviewBeforePost, minutesShare: nextShare },
            );
          }}
        >
          <option value="viewer">{t("meet.afterMeeting.shareViewer")}</option>
          <option value="commenter">{t("meet.afterMeeting.shareCommenter")}</option>
          <option value="editor">{t("meet.afterMeeting.shareEditor")}</option>
        </SelectControl>
      </label>

      {call && <MinutesPosts meeting={meeting} call={call}/>}
      {problem && <p className="mp-problem" role="alert">{problem}</p>}
    </section>
  );
}

/** Review requests must be visible even when the host has never opened Settings. */
export function MinutesPosts({ meeting, call }: { meeting: MeetingView; call?: string }) {
  const t = useT();
  const [posts, setPosts] = useState<MeetingMinutesPostView[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const share = meeting.postMinutes?.share ?? "viewer";

  const loadPosts = useCallback(() => {
    void callCapability<{ posts: MeetingMinutesPostView[] }>("meet.minutes.status", {
      meeting: meeting.id,
      ...(call ? { call } : {}),
    }).then(
      (result) => setPosts(result.posts),
      () => setPosts([]),
    );
  }, [meeting.id, call]);

  useEffect(() => {
    loadPosts();
  }, [loadPosts]);

  useLiveEvents([MEET_EVENTS.minutesPosted, MEET_EVENTS.minutesReviewRequested], loadPosts, loadPosts);

  const approvePost = async (post: MeetingMinutesPostView) => {
    setProblem(undefined);
    setBusy(true);
    try {
      await callCapability("meet.minutes.post", {
        meeting: meeting.id,
        call: post.call,
        summary: post.summary,
        share,
      });
      loadPosts();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const pendingPosts = posts.filter((post) => post.state === "pending_review");
  const postedPosts = posts.filter((post) => post.state === "posted");

  return <>
    {pendingPosts.map((post) => (
      <div key={`${post.call}:${post.summary}`} className="mam-card mam-pending" data-testid="minutes-pending-review" role="status">
        <p className="mam-card-title">{t("meet.afterMeeting.pendingReview")}</p>
        <div className="mam-card-actions">
          {post.file && (
            <a className="mam-link" href={`#/file/${encodeURIComponent(post.file)}`}>
              {t("meet.minutes.openDoc")}
            </a>
          )}
          <button
            type="button"
            className="mh-appoint"
            data-testid="approve-post-minutes"
            disabled={busy}
            onClick={() => void approvePost(post)}
          >
            {t("meet.afterMeeting.approveAndPost")}
          </button>
        </div>
      </div>
    ))}

    {pendingPosts.length > 0 && <div ref={attentionCardHost} className="mam-attention"/>}
    {postedPosts.map((post) => (
      <div key={`${post.call}:${post.summary}`} className="mam-card mam-posted" data-testid="minutes-posted" role="status">
        <p className="mam-card-title">{t("meet.afterMeeting.posted")}</p>
        <div className="mam-card-actions">
          <a className="mam-link" href={`#${conversationRoute(post.conversation)}`}>
            {t("meet.afterMeeting.openConversation")}
          </a>
          {post.file && (
            <a className="mam-link" href={`#/file/${encodeURIComponent(post.file)}`}>
              {t("meet.minutes.openDoc")}
            </a>
          )}
        </div>
      </div>
    ))}

    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </>;
}
