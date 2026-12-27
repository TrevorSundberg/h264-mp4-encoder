// Real packets, taken out of the two files in test/fixtures (one second of a 440 Hz tone each).
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const fixture = name => join(import.meta.dirname, "..", "fixtures", name);

/** The frames of an ADTS file, without their headers, and the AudioSpecificConfig. */
export function readAdts(name) {
  const file = new Uint8Array(readFileSync(fixture(name)));
  const packets = [];
  let config;
  for (let at = 0; at < file.length; ) {
    const [, b1, b2, b3, b4, b5] = file.subarray(at, at + 7);
    const size = ((b3 & 3) << 11) | (b4 << 3) | (b5 >> 5);
    packets.push(file.slice(at + (b1 & 1 ? 7 : 9), at + size));
    const [type, rate, channels] = [(b2 >> 6) + 1, (b2 >> 2) & 15, ((b2 & 1) << 2) | (b3 >> 6)];
    config ??= new Uint8Array([(type << 3) | (rate >> 1), ((rate & 1) << 7) | (channels << 3)]);
    at += size;
  }
  return { packets, description: config };
}

/** The packets of an Ogg Opus file: OpusHead, then audio. OpusTags is dropped. */
export function readOgg(name) {
  const file = new Uint8Array(readFileSync(fixture(name)));
  const packets = [];
  let partial = [];
  for (let at = 0; at < file.length; ) {
    const segments = file.subarray(at + 27, at + 27 + file[at + 26]);
    at += 27 + segments.length;
    for (const size of segments) {
      partial.push(...file.subarray(at, at + size));
      at += size;
      if (size < 255) packets.push(new Uint8Array(partial.splice(0)));
    }
  }
  const [description, , ...audio] = packets;
  return { packets: audio, description };
}
