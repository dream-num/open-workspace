import { turnOnWithDefaults } from "./testing.ts";
import { configureSpeech } from "./transcription.testing.ts";

export async function configureMinutes(call: Parameters<typeof configureSpeech>[0], stub: Parameters<typeof configureSpeech>[1]) {
  const connection = await configureSpeech(call, stub);
  const chosen = await call("models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } });
  if (chosen.status !== 200) throw new Error(chosen.body.message);
  if (!(await turnOnWithDefaults(call, ["minutes.meetings"])).length) throw new Error("Meeting minutes could not be enabled.");
}
