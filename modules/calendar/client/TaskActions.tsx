import { useEffect, useState } from "react";
import { Button } from "@open-workspace/client-core/ui/Button";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import type { NotificationView } from "@open-workspace/core/notification";
import { todosApi, type Todo } from "./todos";

export default function TaskActions({ entry, onRead }: { entry: NotificationView; onRead(): void }) {
  const t = useT();
  const [task, setTask] = useState<Todo>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const id = entry.resource?.type === "todos.item" ? entry.resource.id : undefined;
  useEffect(() => {
    if (!id) return;
    let live = true;
    void todosApi.get(id).then(item => { if (live) setTask(item); }, () => setTask(undefined));
    return () => { live = false; };
  }, [id]);
  if (!id || !task) return null;
  async function complete() {
    if (!id || busy) return;
    setBusy(true);
    setFailed(false);
    try { setTask((await todosApi.complete(id)).item); onRead(); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  }
  return <div className="nt-stream-actions">
    <UserText>{task.title}</UserText>
    {task.state === "done" ? <span>{t("calendar.feed.completed")}</span> :
      task.access !== "read" && task.state === "open" && task.steps.done === task.steps.total &&
      <Button size="sm" disabled={busy} onClick={() => void complete()}>{t("calendar.feed.complete")}</Button>}
    {failed && <p role="alert">{t("calendar.feed.error")}</p>}
  </div>;
}
