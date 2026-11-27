/*
 * Addresses of the shape each platform gives, for tests. None is a real webhook: the ids and tokens are made up, and
 * the tests answer them with stand-ins of the platforms.
 */
export const webhookAddresses = {
  slack: "https://hooks.slack.com/services/T0TEST0001/B0TEST0001/testwebhooktoken0001",
  teams: "https://prod-27.westus.logic.azure.com/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=test-signature",
  "google-chat": "https://chat.googleapis.com/v1/spaces/AAAATESTSPACE/messages?key=test-key&token=test-token",
  discord: "https://discord.com/api/webhooks/123456789012345678/test-webhook-token",
  feishu: "https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-4000-8000-000000000001",
  lark: "https://open.larksuite.com/open-apis/bot/v2/hook/00000000-0000-4000-8000-000000000002",
} as const;
