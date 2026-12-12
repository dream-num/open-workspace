import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Check, CircleAlert, Link } from "@open-workspace/client-core/ui/icons";
import { documentRoute } from "@open-workspace/core/navigation";
import { commentLinkQuery } from "./link-target";

interface CommentPermalinkProps {
  unitId: string;
  subUnitId: string;
  threadId: string;
  commentId: string;
}

export function CommentPermalink({ unitId, subUnitId, threadId }: CommentPermalinkProps) {
  const t = useT();
  const [notice, setNotice] = useState<"workspace.linkCopied" | "office.comments.copyFailed">();
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function copy() {
    // A permalink carries only the thread address, never the sender's return route or file access token.
    const url = `${window.location.origin}/#${documentRoute(unitId)}?${commentLinkQuery(subUnitId, threadId)}`;
    try {
      await navigator.clipboard.writeText(url);
      setNotice("workspace.linkCopied");
    } catch {
      setNotice("office.comments.copyFailed");
    }
  }

  const Icon = notice === "workspace.linkCopied" ? Check : notice ? CircleAlert : Link;
  return <button type="button" className="ow-comment-header-action" data-comment-copy
    aria-label={t("workspace.copyLink")} title={t(notice ?? "workspace.copyLink")}
    onClick={(event) => { event.stopPropagation(); void copy(); }}>
    <Icon size={18}/>
    <span className="sr-only" role="status">{notice && t(notice)}</span>
  </button>;
}
