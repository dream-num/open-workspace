import { radialLayout } from "./radial-layout";

// Only category codes cross this boundary. Names, source IDs and evidence remain in the page.
self.onmessage = ({ data }: MessageEvent<string[]>) => {
  const layout = radialLayout(data);
  self.postMessage(layout, { transfer: [layout.positions.buffer] });
};
