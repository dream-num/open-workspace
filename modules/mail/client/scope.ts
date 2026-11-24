/*
 * Each mailbox apart (MAIL-023): an answer is kept only by the mailbox that asked for it, and only when no later
 * question of the same kind was asked meanwhile. Switching from support@ to one's own mailbox while support@'s list is
 * on its way drops that list when it comes, so it never shows under the other mailbox.
 */
export function mailboxAnswers() {
  let current: string | undefined;
  let counter = 0;
  const latest = new Map<string, number>();
  return {
    get mailbox() { return current; },
    switchTo(mailbox: string) { current = mailbox; },
    /**
     * Asks for the mailbox; answers `{ value }`, or nothing when the answer came too late to be shown. A refusal that
     * came too late is dropped the same way.
     */
    async ask<T>(kind: string, mailbox: string, work: () => Promise<T>): Promise<{ value: T } | undefined> {
      const mine = ++counter;
      latest.set(kind, mine);
      const fresh = () => current === mailbox && latest.get(kind) === mine;
      try {
        const value = await work();
        return fresh() ? { value } : undefined;
      } catch (error) {
        if (fresh()) throw error;
        return undefined;
      }
    },
  };
}
export type MailboxAnswers = ReturnType<typeof mailboxAnswers>;
