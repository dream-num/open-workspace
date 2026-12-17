import { moduleMessages } from "@open-workspace/server-core/localization";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

export const copilotMessages = moduleMessages(english, { "zh-CN": chinese });
