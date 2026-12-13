// One local diagnostic worker per receiver page. Never forward or retain a frame payload.
interface FrameEvent {
  transformer: { options: { primary: boolean }; readable: ReadableStream<unknown> };
}

const counts: { primary: boolean; frames: number }[] = [];
let failures = 0;
const scope = self as unknown as {
  onrtctransform(event: FrameEvent): void;
  onmessage(): void;
  postMessage(message: unknown): void;
};
scope.onrtctransform = ({ transformer }) => {
  const row = { primary: transformer.options.primary, frames: 0 };
  counts.push(row);
  void transformer.readable.pipeTo(new WritableStream({ write() { row.frames++; } })).catch(() => { failures++; });
};
scope.onmessage = () => scope.postMessage({ counts, failures, at: performance.now() });
