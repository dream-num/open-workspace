import type { ReactNode } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { Banner } from "@open-workspace/client-core/ui/Banner";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { RefreshCw, Star, StarFilled } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { groupSubscriptions, type GroupPreference, type GroupSubscription } from "@open-workspace/core/groups";

export function updatePreference(id: string, patch: { subscription?: GroupSubscription; favorite?: boolean; visit?: boolean; topicId?: string; starred?: boolean }) {
  return callCapability<GroupPreference>("organization.group.preference.update", { id, ...patch });
}

export function Subscription({ value, change, disabled }: { value?: GroupSubscription; change: (value: GroupSubscription) => void; disabled?: boolean }) {
  const t = useT();
  return <SelectControl aria-label={t("organization.groups.subscription")} value={value ?? "each"} disabled={disabled}
    onChange={event => change(event.target.value as GroupSubscription)}>
    {groupSubscriptions.map(option => <option key={option} value={option}>{t(`organization.groups.subscription.${option}`)}</option>)}
  </SelectControl>;
}

export function Favorite({ active, select, disabled, topic }: { active?: boolean; select: () => void; disabled?: boolean; topic?: boolean }) {
  const t = useT();
  return <IconButton className="grp-favorite" size="sm" icon={active ? StarFilled : Star} disabled={disabled}
    label={t(topic ? "organization.groups.starTopic" : "organization.groups.favorite")} aria-pressed={Boolean(active)} onClick={select}/>;
}

export function GroupError({ message, retry }: { message: string; retry?: () => void }) {
  const t = useT();
  if (!message) return null;
  return <Banner tone="error" actions={retry && <Button size="sm" icon={RefreshCw} onClick={retry}>{t("organization.spaces.retry")}</Button>}>
    {message}
  </Banner>;
}

export function GroupEmpty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return <div className="grp-empty" role="status">
    {icon}
    <strong>{title}</strong>
    {children}
  </div>;
}
