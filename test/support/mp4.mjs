// A small MP4 reader, so that the structure of files is checked even without ffprobe.

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "dinf", "mvex", "moof", "traf"]);

/** The boxes in bytes [from, to) as { type, at, body, end, children }. Throws if sizes do not add up. */
export function boxes(file, from = 0, to = file.length) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const found = [];
  let at = from;
  while (at < to) {
    let size = view.getUint32(at);
    const type = String.fromCharCode(...file.subarray(at + 4, at + 8));
    let body = at + 8;
    if (size === 1) {
      size = Number(view.getBigUint64(body));
      body += 8;
    }
    const end = at + size;
    if (end < body || end > to) throw new Error(`Box ${JSON.stringify(type)} at ${at} has a bad size of ${size}`);
    found.push({ type, at, body, end, children: CONTAINERS.has(type) ? boxes(file, body, end) : [] });
    at = end;
  }
  return found;
}

const child = (box, ...path) => path.reduce((parent, type) => parent?.children.find(({ type: name }) => name === type), box);

/**
 * All tracks with their samples, of both plain and fragmented files:
 * { kind: "vide" | "soun", codec, timescale, duration, samples: [{ data, duration, start, isKey, offset }] }
 */
export function readTracks(file) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const u32 = at => view.getUint32(at);
  const u64 = at => Number(view.getBigUint64(at));
  const top = boxes(file);
  const moov = top.find(({ type }) => type === "moov");
  const tracks = moov.children.filter(({ type }) => type === "trak").map(trak => {
    const mdhd = child(trak, "mdia", "mdhd").body;
    const stbl = child(trak, "mdia", "minf", "stbl");
    const table = type => child(stbl, type)?.body;
    const entry = table("stsd") + 8;
    const track = {
      id: u32(child(trak, "tkhd").body + 20),
      kind: String.fromCharCode(...file.subarray(child(trak, "mdia", "hdlr").body + 8, child(trak, "mdia", "hdlr").body + 12)),
      codec: String.fromCharCode(...file.subarray(entry + 4, entry + 8)),
      width: u32(child(trak, "tkhd").body + 88) / 65536,
      height: u32(child(trak, "tkhd").body + 92) / 65536,
      timescale: u32(mdhd + 20),
      duration: u64(mdhd + 24),
      samples: [],
    };

    const durations = [];
    for (let i = 0, at = table("stts") + 8; i < u32(table("stts") + 4); ++i, at += 8) {
      for (let n = u32(at); n > 0; --n) durations.push(u32(at + 4));
    }
    const count = u32(table("stsz") + 8);
    const sync = table("stss") === undefined ? undefined : new Set(Array.from({ length: u32(table("stss") + 4) }, (_, i) => u32(table("stss") + 8 + i * 4)));
    const wide = table("co64") !== undefined;
    const offsets = wide ? table("co64") : table("stco");
    const runs = Array.from({ length: u32(table("stsc") + 4) }, (_, i) => [u32(table("stsc") + 8 + i * 12), u32(table("stsc") + 12 + i * 12)]);
    let start = 0;
    for (let chunk = 1; chunk <= u32(offsets + 4); ++chunk) {
      let offset = wide ? u64(offsets + chunk * 8) : u32(offsets + 4 + chunk * 4);
      const [, perChunk] = runs.findLast(([first]) => first <= chunk);
      for (let n = 0; n < perChunk; ++n) {
        const index = track.samples.length;
        const size = u32(table("stsz") + 12 + index * 4);
        track.samples.push({ data: file.subarray(offset, offset + size), duration: durations[index], start, isKey: sync ? sync.has(index + 1) : true, offset });
        offset += size;
        start += durations[index];
      }
    }
    if (track.samples.length !== count || durations.length !== count) throw new Error(`Track ${track.id}: the sample tables disagree`);
    return track;
  });

  for (const moof of top.filter(({ type }) => type === "moof")) {
    for (const traf of moof.children.filter(({ type }) => type === "traf")) {
      const track = tracks.find(({ id }) => id === u32(child(traf, "tfhd").body + 4));
      let start = u64(child(traf, "tfdt").body + 4);
      const trun = child(traf, "trun").body;
      let offset = moof.at + view.getInt32(trun + 8);
      for (let i = 0, at = trun + 12; i < u32(trun + 4); ++i, at += 12) {
        const [duration, size, flags] = [u32(at), u32(at + 4), u32(at + 8)];
        track.samples.push({ data: file.subarray(offset, offset + size), duration, start, isKey: !(flags & 0x10000), offset });
        offset += size;
        start += duration;
      }
    }
  }
  return tracks;
}

/** The length-prefixed NAL units of a sample. Type 5 is a key frame's slice, 1 any other's. */
export function nalUnits(sample) {
  const units = [];
  const view = new DataView(sample.buffer, sample.byteOffset, sample.byteLength);
  for (let at = 0; at < sample.length; ) {
    const size = view.getUint32(at);
    if (!size || at + 4 + size > sample.length) throw new Error(`Bad NAL unit size ${size}`);
    units.push({ type: sample[at + 4] & 31, size, data: sample.subarray(at + 4, at + 4 + size) });
    at += 4 + size;
  }
  return units;
}

export const videoTrack = file => readTracks(file).find(({ kind }) => kind === "vide");
export const audioTrack = file => readTracks(file).find(({ kind }) => kind === "soun");
