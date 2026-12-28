// Synthetic frames.

/** A textured RGBA image that moves with `index`, so that every frame differs from the last. */
export function pattern(width, height, index) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0, at = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x, at += 4) {
      data[at] = x * 2 + index * 5;
      data[at + 1] = y * 2 + ((x + index * 3) & 16 ? 40 : 0);
      data[at + 2] = ((x + index * 2) ^ y) & 255;
      data[at + 3] = 255;
    }
  }
  return data;
}

export const patterns = (width, height, count) => Array.from({ length: count }, (_, index) => pattern(width, height, index));

/** Incompressible pixels, the same ones for the same seed. */
export function noise(size, seed = 1) {
  const data = new Uint8Array(size);
  for (let i = 0, state = seed * 2654435761 >>> 0 || 1; i < size; ++i) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    data[i] = state;
  }
  return data;
}

export function solid(width, height, [r, g, b, a = 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let at = 0; at < data.length; at += 4) data.set([r, g, b, a], at);
  return data;
}

/** Red and green weights of luma; blue has the rest. */
export const MATRICES = { bt709: [0.2126, 0.7152], bt601: [0.299, 0.587] };

export function rgbToYuv([r, g, b], matrix) {
  const [kr, kg] = MATRICES[matrix];
  const kb = 1 - kr - kg;
  const luma = kr * r + kg * g + kb * b;
  return [16 + (luma * 219) / 255, 128 + ((b - luma) / (2 - 2 * kb)) * (224 / 255), 128 + ((r - luma) / (2 - 2 * kr)) * (224 / 255)];
}

export function yuvToRgb([y, u, v], matrix) {
  const [kr, kg] = MATRICES[matrix];
  const kb = 1 - kr - kg;
  const luma = ((y - 16) * 255) / 219;
  const r = luma + ((v - 128) * 255 * (2 - 2 * kr)) / 224;
  const b = luma + ((u - 128) * 255 * (2 - 2 * kb)) / 224;
  return [r, (luma - kr * r - kb * b) / kg, b].map(value => Math.min(255, Math.max(0, value)));
}

/** RGBA pixels as "rgba", "bgra", "rgb" or "bgr". */
export function reorder(rgba, format) {
  const order = [...format].map(channel => "rgba".indexOf(channel));
  const result = new Uint8Array((rgba.length / 4) * order.length);
  for (let from = 0, to = 0; from < rgba.length; from += 4) for (const channel of order) result[to++] = rgba[from + channel];
  return result;
}

/** Vertical stripes of saturated colors. Each is wider than a macroblock at the sizes used. */
export const COLORS = [
  [0xe4, 0x3e, 0x3e], [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255], [255, 255, 255], [0, 0, 0], [128, 128, 128],
];

/** The color at column x of `stripes`. */
export const stripeAt = (x, width) => COLORS[Math.min(COLORS.length - 1, Math.floor((x * COLORS.length) / width))];

/** The stripes in any pixel format, converted here in floating point and not by the library. */
export function stripes(width, height, format, matrix = "bt709") {
  if (format !== "i420" && format !== "nv12") {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0, at = 0; y < height; ++y) {
      for (let x = 0; x < width; ++x, at += 4) data.set([...stripeAt(x, width), 255], at);
    }
    return reorder(data, format);
  }
  const pixels = width * height;
  const data = new Uint8Array((pixels * 3) / 2);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) data[y * width + x] = Math.round(rgbToYuv(stripeAt(x, width), matrix)[0]);
  }
  for (let y = 0; y < height / 2; ++y) {
    for (let x = 0; x < width / 2; ++x) {
      const [, u, v] = rgbToYuv(stripeAt(x * 2, width), matrix).map(Math.round);
      const at = y * (width / 2) + x;
      if (format === "nv12") data.set([u, v], pixels + at * 2);
      else {
        data[pixels + at] = u;
        data[(pixels * 5) / 4 + at] = v;
      }
    }
  }
  return data;
}
