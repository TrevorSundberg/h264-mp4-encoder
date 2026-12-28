// Raw sound in every format that addAudio accepts, and what is needed to compare it.

/** A sine wave as an array of numbers. */
export const sine = (sampleRate, frequency, length, gain = 0.5) =>
  Float32Array.from({ length }, (_, i) => gain * Math.sin((2 * Math.PI * frequency * i) / sampleRate));

/** G.711, by looking for the code whose value is nearest. `values` are those of all 256 codes, times 32768. */
const nearest = values => value => values.reduce((best, candidate, code) => (Math.abs(candidate - value * 32768) < Math.abs(values[best] - value * 32768) ? code : best), 0);
const ALAW = nearest(Array.from({ length: 256 }, (_, code) => {
  const [power, step] = [((code ^ 0x55) >> 4) & 7, ((code ^ 0x55) & 15) * 2 + 1];
  return (code & 128 ? 8 : -8) * (power ? (step + 32) * 2 ** (power - 1) : step);
}));
const ULAW = nearest(Array.from({ length: 256 }, (_, code) => {
  const [power, step] = [(~code >> 4) & 7, (~code & 15) * 2 + 1];
  return (code & 128 ? 4 : -4) * ((step + 32) * 2 ** power - 33);
}));
const clamp = (value, bits) => Math.max(-(2 ** (bits - 1)), Math.min(2 ** (bits - 1) - 1, Math.round(value * 2 ** (bits - 1))));

const WRITERS = {
  u8: [1, (view, at, value) => view.setUint8(at, clamp(value, 8) + 128)],
  s8: [1, (view, at, value) => view.setInt8(at, clamp(value, 8))],
  alaw: [1, (view, at, value) => view.setUint8(at, ALAW(value))],
  ulaw: [1, (view, at, value) => view.setUint8(at, ULAW(value))],
  s16: [2, (view, at, value, isLittle) => view.setInt16(at, clamp(value, 16), isLittle)],
  s24: [3, (view, at, value, isLittle) => [0, 8, 16].forEach((shift, i) => view.setUint8(at + (isLittle ? i : 2 - i), (clamp(value, 24) >> shift) & 255))],
  s32: [4, (view, at, value, isLittle) => view.setInt32(at, clamp(value, 32), isLittle)],
  f32: [4, (view, at, value, isLittle) => view.setFloat32(at, value, isLittle)],
  f64: [8, (view, at, value, isLittle) => view.setFloat64(at, value, isLittle)],
};
export const FORMATS = Object.entries(WRITERS).flatMap(([name, [bytes]]) => (bytes > 1 ? [name, `${name}be`] : [name])).flatMap(name => [name, `${name}-planar`]);

/** Writes channels, given as arrays of numbers, in a format. */
export function pack(channels, format) {
  const [, name, end, planar] = /^(\w\d+|\wlaw)(be)?(-planar)?$/.exec(format);
  const [bytes, write] = WRITERS[name];
  const length = channels[0].length;
  const data = new Uint8Array(length * channels.length * bytes);
  const view = new DataView(data.buffer);
  channels.forEach((channel, c) => channel.forEach((value, i) => write(view, (planar ? c * length + i : i * channels.length + c) * bytes, value, !end)));
  return data;
}

const text = value => Array.from(value, character => character.charCodeAt(0));
const little = (value, bytes) => Array.from({ length: bytes }, (_, i) => Math.floor(value / 256 ** i) % 256);

/**
 * A WAV file. `mask` or `extended` use the newer form of its header, `extra` comes before the samples and
 * `tail` after them. `size` is what a file says that was never completed. `isLong` is the form for more than 4 GB.
 */
export function wav(channels, sampleRate, format, { mask, extended = mask !== undefined, size, extra = [], tail = [], isLong = false } = {}) {
  const data = pack(channels, format);
  const bytes = WRITERS[format][0];
  const tag = { f32: 3, f64: 3, alaw: 6, ulaw: 7 }[format] ?? 1;
  const header = [
    ...little(extended ? 0xfffe : tag, 2), ...little(channels.length, 2), ...little(sampleRate, 4),
    ...little(sampleRate * channels.length * bytes, 4), ...little(channels.length * bytes, 2), ...little(bytes * 8, 2),
    ...(extended ? [22, 0, ...little(bytes * 8, 2), ...little(mask ?? 0, 4), ...little(tag, 2), 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71] : []),
  ];
  const long = isLong ? [...text("ds64"), ...little(28, 4), ...little(0, 8), ...little(data.length, 8), ...little(0, 12)] : [];
  const chunks = [...long, ...extra, ...text("fmt "), ...little(header.length, 4), ...header, ...text("data"), ...little(isLong ? 0xffffffff : size ?? data.length, 4)];
  const whole = isLong ? 0xffffffff : size ?? 4 + chunks.length + data.length + tail.length;
  return Uint8Array.from([...text(isLong ? "RF64" : "RIFF"), ...little(whole, 4), ...text("WAVE"), ...chunks, ...data, ...tail]);
}

/** One channel out of 16-bit samples, as numbers from -1 to 1. */
export const channelOf = (pcm, channels, channel) =>
  Float32Array.from({ length: pcm.length / 2 / channels }, (_, i) => pcm.readInt16LE((i * channels + channel) * 2) / 32768);

/** How much stronger `expected` is than its difference to `actual`, in dB, between two sample numbers. */
export function signalToNoise(actual, expected, from = 0, to = expected.length) {
  let signal = 0;
  let noise = 0;
  for (let i = from; i < to; ++i) {
    signal += expected[i] ** 2;
    noise += (actual[i] - expected[i]) ** 2;
  }
  return 10 * Math.log10(signal / noise);
}
