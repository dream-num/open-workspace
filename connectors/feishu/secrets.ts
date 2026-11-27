/** Feishu issues four values for one app, and an installation keeps two secrets. Each secret holds two of them,
 * written as `first:second` and divided at the first colon: the first value is one Feishu generates without a
 * colon, and the second, which a developer may type, keeps any colon of its own. */
function pair(value: unknown): [string, string] | undefined {
  if (typeof value !== "string") return undefined;
  const at = value.indexOf(":");
  if (at < 1 || at === value.length - 1) return undefined;
  return [value.slice(0, at), value.slice(at + 1)];
}

/** The signing secret: `<Verification Token>:<Encrypt Key>`. */
export function signingSecret(secret: unknown): { verificationToken: string; encryptKey: string } | undefined {
  const parts = pair(secret);
  return parts && { verificationToken: parts[0], encryptKey: parts[1] };
}

/** The bot credential: `<App ID>:<App Secret>`. */
export function botCredential(credential: unknown): { appId: string; appSecret: string } | undefined {
  const parts = pair(credential);
  return parts && { appId: parts[0], appSecret: parts[1] };
}
