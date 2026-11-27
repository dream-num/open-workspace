/** Feishu and Lark are one product run as two services with separate tenants, accounts and addresses. An
 * installation chooses one by the platform it is made for. */
export const feishuHosts = { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" } as const;
export type FeishuPlatform = keyof typeof feishuHosts;
