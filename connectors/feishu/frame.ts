import protobuf from "protobufjs/minimal.js";

// Lark's pbbp2.Frame and Header (larksuite/oapi-sdk-go, ws/pbbp2.pb.go).
// The two unsigned 64-bit IDs must round-trip without going through a JS number.
export interface Frame {
  seq: string;
  log: string;
  service: number;
  method: number;
  headers: [string, string][];
  encoding?: string;
  type?: string;
  payload?: Uint8Array;
  trace?: string;
}

function header(bytes: Uint8Array): [string, string] {
  const reader = protobuf.Reader.create(bytes);
  let key = "", value = "";
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === 10) key = reader.string();
    else if (tag === 18) value = reader.string();
    else reader.skipType(tag & 7);
  }
  return [key, value];
}

export function decodeFrame(data: Uint8Array): Frame {
  const reader = protobuf.Reader.create(data);
  const frame: Frame = { seq: "0", log: "0", service: 0, method: -1, headers: [] };
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    switch (tag) {
      case 8: frame.seq = reader.uint64().toString(); break;
      case 16: frame.log = reader.uint64().toString(); break;
      case 24: frame.service = reader.int32(); break;
      case 32: frame.method = reader.int32(); break;
      case 42: frame.headers.push(header(reader.bytes())); break;
      case 50: frame.encoding = reader.string(); break;
      case 58: frame.type = reader.string(); break;
      case 66: frame.payload = reader.bytes(); break;
      case 74: frame.trace = reader.string(); break;
      default: reader.skipType(tag & 7);
    }
  }
  return frame;
}

export function encodeFrame(frame: Frame): Uint8Array {
  const writer = protobuf.Writer.create().uint32(8).uint64(frame.seq).uint32(16).uint64(frame.log)
    .uint32(24).int32(frame.service).uint32(32).int32(frame.method);
  for (const [key, value] of frame.headers) writer.uint32(42).fork().uint32(10).string(key).uint32(18).string(value).ldelim();
  if (frame.encoding !== undefined) writer.uint32(50).string(frame.encoding);
  if (frame.type !== undefined) writer.uint32(58).string(frame.type);
  if (frame.payload) writer.uint32(66).bytes(frame.payload);
  if (frame.trace !== undefined) writer.uint32(74).string(frame.trace);
  return writer.finish();
}
