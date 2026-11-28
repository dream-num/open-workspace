import { createServer, type AddressInfo } from "node:net";

export interface ReceivedMail { from: string; to: string; data: string }

/** A disposable loopback SMTP relay shared by message-delivery and booking tests. */
export async function captureSmtp(received: ReceivedMail[] = []) {
  const relay = createServer((socket) => {
    let buffer = "";
    let from = "";
    let to = "";
    let data: string[] | undefined;
    const say = (line: string) => socket.write(`${line}\r\n`);
    say("220 relay ready");
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      let end: number;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === ".") { received.push({ from, to, data: data.join("\r\n") }); data = undefined; say("250 queued"); } else data.push(line);
          continue;
        }
        const verb = line.split(" ")[0].toUpperCase();
        if (verb === "EHLO") socket.write("250-relay\r\n250 AUTH PLAIN\r\n");
        else if (verb === "AUTH") say(Buffer.from(line.split(" ")[2] ?? "", "base64").toString("utf8") === "\u0000relay@acme.test\u0000app-password" ? "235 ok" : "535 no");
        else if (verb === "MAIL") { from = /<([^>]*)>/.exec(line)?.[1] ?? ""; say("250 ok"); }
        else if (verb === "RCPT") { to = /<([^>]*)>/.exec(line)?.[1] ?? ""; say(to.endsWith("@refused.test") ? "550 5.1.1 no such user" : "250 ok"); }
        else if (verb === "DATA") { data = []; say("354 go on"); }
        else if (verb === "QUIT") { say("221 bye"); socket.end(); }
        else say("502 unknown");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    relay.once("error", reject);
    relay.listen(0, "127.0.0.1", resolve);
  });
  return { received, port: (relay.address() as AddressInfo).port, close: () => new Promise<void>(resolve => relay.close(() => resolve())) };
}

export const mailText = (data: string) => Buffer.from((data.split("Content-Transfer-Encoding: base64\r\n\r\n")[1] ?? "").split("\r\n--")[0].replace(/\r\n/g, ""), "base64").toString("utf8");
