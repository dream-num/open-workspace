import { writeFile } from "node:fs/promises";
import { defineExtension } from "@open-workspace/extension-sdk";

const result = defineExtension({
  apiVersion: 1,
  id: "northstar",
  version: "1.0.0",
  name: { "en-US": "Northstar reviews", "zh-CN": "北辰审阅" },
  brand: { "en-US": "Northstar", "zh-CN": "北辰" },
  navigation: [{ label: { "en-US": "Review files", "zh-CN": "审阅文件" }, href: "#/files" }],
  fileActions: [{
    id: "northstar.review.copy",
    operation: "copy",
    label: { "en-US": "Create review copy", "zh-CN": "创建审阅副本" },
    description: "Creates a review copy of a permitted document or spreadsheet.",
    allowedKinds: ["doc", "sheet"],
    copyNamePrefix: { "en-US": "Review —", "zh-CN": "审阅 —" }
  }]
});

await writeFile(new URL("./workspace-extension.json", import.meta.url), JSON.stringify(result, null, 2) + "\n");
