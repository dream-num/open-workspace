/**
 * A private rolling HLS window for the browser compositor's fragmented MP4.
 * The caller owns the event, authorizes every read and destroys the window on revocation.
 * No file paths or public listener. Accept complete, contiguous MP4 boxes from the encoder.
 */
function boxes(data: Buffer) {
  const result: { type: string; bytes: Buffer }[] = [];
  for (let offset = 0; offset < data.length;) {
    const length = data.readUInt32BE(offset);
    if (length < 8 || length > data.length - offset) throw new Error("Invalid MP4 box length");
    result.push({ type: data.toString("ascii", offset + 4, offset + 8), bytes: data.subarray(offset, offset + length) });
    offset += length;
  }
  return result;
}

function child(data: Buffer, type: string) {
  const found = boxes(data.subarray(8)).find(box => box.type === type);
  if (!found) throw new Error("Missing MP4 box " + type);
  return found.bytes;
}

function videoClock(movie: Buffer) {
  for (const track of boxes(movie.subarray(8)).filter(box => box.type === "trak")) {
    const media = child(track.bytes, "mdia");
    if (child(media, "hdlr").toString("ascii", 16, 20) !== "vide") continue;
    const header = child(track.bytes, "tkhd"), timing = child(media, "mdhd");
    const id = header.readUInt32BE(header[8] === 1 ? 28 : 20);
    const scale = timing.readUInt32BE(timing[8] === 1 ? 28 : 20);
    if (scale && id) return { id, scale };
  }
  throw new Error("No timed video track");
}

function timestamp(fragment: Buffer, clock: ReturnType<typeof videoClock>) {
  for (const track of boxes(fragment.subarray(8)).filter(box => box.type === "traf")) {
    if (child(track.bytes, "tfhd").readUInt32BE(12) !== clock.id) continue;
    const time = child(track.bytes, "tfdt");
    const ticks = time[8] === 1 ? Number(time.readBigUInt64BE(12)) : time.readUInt32BE(12);
    if (Number.isSafeInteger(ticks)) return ticks / clock.scale;
  }
  throw new Error("Missing video timestamp");
}

export function createLiveWindow(publish?: (range: { first: number; end: number } | undefined) => void) {
  const segments: { name: string; duration: number; bytes: Buffer }[] = [];
  let init: Buffer | undefined, clock: ReturnType<typeof videoClock> | undefined;
  let pending: { start: number; bytes: Buffer } | undefined;
  let sequence = 0, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    segments.length = 0;
    pending = init = clock = undefined;
    publish?.(undefined);
  }
  function append(data: Buffer) {
    if (closed || !data.length || data.length > 16 * 1024 * 1024) throw new Error("Invalid live chunk");
    const parts = boxes(data);
    let at = 0;
    if (!init) {
      if (parts[0]?.type !== "ftyp" || parts[1]?.type !== "moov") throw new Error("Missing MP4 initialization");
      clock = videoClock(parts[1].bytes);
      init = Buffer.concat([parts[0].bytes, parts[1].bytes]);
      at = 2;
    }
    for (; at < parts.length; at += 2) {
      const header = parts[at], body = parts[at + 1];
      if (header.type !== "moof" || body?.type !== "mdat") throw new Error("Incomplete MP4 fragment");
      const start = timestamp(header.bytes, clock!);
      // Derive EXTINF from the next decode timestamp. Recorder callbacks can carry several fragments.
      if (pending) {
        const duration = start - pending.start;
        if (!(duration > 0 && duration <= 4)) throw new Error("Discontinuous live timestamps");
        segments.push({ name: sequence++ + ".m4s", duration, bytes: pending.bytes });
        if (segments.length > 12) segments.shift();
      }
      pending = { start, bytes: Buffer.concat([header.bytes, body.bytes]) };
    }
  }
  return {
    close,
    append(data: Buffer) {
      const previous = sequence;
      try {
        append(data);
        if (sequence !== previous) publish?.({ first: sequence - segments.length, end: sequence });
      } catch (error) { close(); throw error; }
    },
    read(name: string) {
      if (closed || !segments.length) return;
      if (name === "init.mp4") return init;
      if (name !== "index.m3u8") return segments.find(entry => entry.name === name)?.bytes;
      return Buffer.from([
        "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:4", "#EXT-X-MEDIA-SEQUENCE:" + (sequence - segments.length),
        '#EXT-X-MAP:URI="init.mp4"', ...segments.flatMap(segment => ["#EXTINF:" + segment.duration.toFixed(6) + ",", segment.name]), "",
      ].join("\n"));
    },
  };
}
