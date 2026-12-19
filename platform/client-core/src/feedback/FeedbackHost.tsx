import { lazy, Suspense, useEffect, useState } from "react";
import { LoadingBar } from "../ui/LoadingBar";
import { closeFeedbackDialog, getFeedbackDialogState, subscribeFeedbackDialog } from "./trigger";

const FeedbackDialog = lazy(() => import("./FeedbackDialog"));

/**
 * Mounted inside WorkspacePage so opening "Send feedback" from the Account Menu or Help Centre
 * lazy-loads the screenshot editor dialog over the workspace without adding weight to the entry script.
 */
export function FeedbackHost() {
  const [request, setRequest] = useState(getFeedbackDialogState);

  useEffect(() => subscribeFeedbackDialog(setRequest), []);

  if (!request.open) return null;
  return (
    <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <FeedbackDialog pagePath={request.pagePath} onClose={closeFeedbackDialog}/>
    </Suspense>
  );
}
