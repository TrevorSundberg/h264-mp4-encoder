// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Chooses the quantizer of every frame so that the video meets a bitrate. The GPU works on several
// frames at once, so the sizes of the last few are not known yet, and are estimated.

/** Key frames have a quantizer that is this much lower, as all frames until the next one build on them. */
export const KEY_OFFSET = 2;
const LOWEST = 10;
const HIGHEST = 51;
/** The largest changes from one frame to the next. Quality returns slowly, but a sudden storm must not take the bits of many seconds. */
const MAX_FALL = 3;
const MAX_RISE = 8;

/** Usually, bits double every 6 steps of the quantizer. With noise, which vanishes at some point, it may take only 2. */
const USUAL_STEPS = 6;
const FEWEST_STEPS = 1.5;
const MOST_STEPS = 9;
/** How much evidence it takes to believe in another number, in squared steps. */
const PRIOR = 12;

/** What a kind of frame takes, at the quantizer that it had last. */
interface Cost {
  bits: number;
  quantizer: number;
}

interface Frame {
  isKey: boolean;
  quantizer: number;
  /** Bits it should have had. */
  target: number;
  estimate: number;
}

export interface RateControl {
  /** The quantizer for the next frame, before the offset of key frames. */
  next(isKey: boolean, kbps: number, frameRate: number): number;
  /** Takes the size of a frame. They must come in order. */
  done(bits: number): void;
}

/**
 * `delay` is how many frames may be on their way when the next one begins. Sizes that arrive
 * earlier wait until then, so that the video does not depend on how fast the GPU is.
 */
export const createRateControl = (pixels: number, groupOfPictures: number, delay: number): RateControl => {
  /** Frames whose size was not considered yet, and the sizes among them that are known. */
  const frames: Frame[] = [];
  const sizes: number[] = [];
  let learned = 0;
  const key: Cost = { bits: 0, quantizer: 26 };
  const inter: Cost = { bits: 0, quantizer: 26 };
  /** Steps of the quantizer that halve the bits, and how sizes changed along with the quantizer. */
  let steps = USUAL_STEPS;
  let squares = 0;
  let products = 0;
  /** Bits beyond the target, of the known frames. */
  let debt = 0;
  let last: number | undefined;

  const bitsAt = ({ bits, quantizer }: Cost, wanted: number): number => bits * 2 ** ((quantizer - wanted) / steps);

  const learn = (): void => {
    for (; sizes.length && frames.length > delay; ++learned) {
      const { isKey, quantizer, target } = frames.shift()!;
      const size = Math.max(1, sizes.shift()!);
      const kind = isKey ? key : inter;
      // The first of each kind shows how far off the guess was.
      const isFirst = learned === (isKey ? 0 : 1);
      if (!isKey && !isFirst) {
        const change = quantizer - kind.quantizer;
        squares = squares * 0.95 + change * change;
        products = products * 0.95 + change * Math.log2(kind.bits / size);
        steps = Math.max(FEWEST_STEPS, Math.min(MOST_STEPS, (squares + PRIOR) / Math.max(0.1, products + PRIOR / USUAL_STEPS)));
      }
      const weight = isFirst ? 1 : isKey ? 0.5 : 0.4;
      kind.bits = bitsAt(kind, quantizer) * (1 - weight) + size * weight;
      kind.quantizer = quantizer;
      debt += size - target;
    }
  };

  return {
    next(isKey, kbps, frameRate) {
      const target = (kbps * 1000) / frameRate;
      if (last === undefined) {
        // About the same guess as for the browser's encoder, and typical proportions.
        const average = pixels * 0.045 * (2073600 / pixels) ** 0.25 * 2 ** (7 / 6);
        inter.bits = average * 0.75;
        key.bits = average * 5;
      }
      learn();
      // A still picture must not save up bits for minutes, nor a storm take them from the rest.
      debt = Math.max(-target * frameRate, Math.min(target * frameRate * 2, debt));
      const pending = frames.reduce((sum, { estimate, target }) => sum + estimate - target, 0);
      // Get even within about a second, but not at any price: half the bits are 6 steps of the quantizer.
      const wanted = Math.max(target / 2, Math.min(target * 2, target - (debt + pending) / frameRate));
      const share = groupOfPictures ? 1 / groupOfPictures : 0;
      const cost = bitsAt(inter, 26) * (1 - share) + bitsAt(key, 26 - KEY_OFFSET) * share;
      let quantizer = 26 + steps * Math.log2(Math.max(1, cost) / wanted);
      if (last !== undefined) quantizer = Math.max(last - MAX_FALL, Math.min(last + MAX_RISE, quantizer));
      last = Math.round(Math.max(LOWEST, Math.min(HIGHEST, quantizer)));
      const used = Math.max(LOWEST, last - (isKey ? KEY_OFFSET : 0));
      frames.push({ isKey, quantizer: used, target, estimate: bitsAt(isKey ? key : inter, used) });
      return last;
    },
    done: bits => void sizes.push(bits),
  };
};
