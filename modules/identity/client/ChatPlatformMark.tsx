import { MessagesSquare } from "@open-workspace/client-core/ui/icons";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./chat-platform-marks.svg?no-inline";

const marks = new Map(["slack", "feishu", "dingtalk", "discord", "teams", "googlechat", "wecom"]
  .map(id => [id, artworkIcon(sprite, "chat-" + id)]));
export function PlatformMark({ platform, size = 32 }: { platform: string; size?: number }) {
  const Mark = marks.get(platform === "lark" ? "feishu" : platform) ?? MessagesSquare;
  return <Mark className="id-platform-mark" size={size}/>;
}
