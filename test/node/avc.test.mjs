// The H.264 of browsers is changed to fit our files. Node has no such encoder, so this uses
// parameter sets that browsers and x264 have produced.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { needsFfmpeg, save } from "../support/ffmpeg.mjs";
import { repository } from "../support/package.mjs";

const { outputFiles } = await build({ entryPoints: [join(repository, "src", "avc.ts")], format: "esm", write: false });
const { keepSlices, labelSps, readDescription } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const bytes = hex => Uint8Array.from(Buffer.from(hex, "hex"));

/** The avcC records of 1280x720 videos. */
const DESCRIPTIONS = {
  "Chrome, hardware, High": "0164041fffe1001e6764041facd2014016effc0004000502000003000200000300791e1108d401000468ee3c80fdf8f800",
  "Chrome, hardware, Baseline": "0142041fffe1001d6742041fe900a00b77fe00020002810000030001000003003c8f08846a01000468ce3c80",
  "Chrome, software, High": "01640c1fffe1001367640c1fac18d00a00b74d40404041e1108d4001000468ce3c80fdf8f800",
  "Chrome, software, Baseline": "0142c01fffe100126742c01f8c6805005ba6a0202020f08846a001000468ce3c80",
  "Firefox, Baseline": "0142c01f030100196742c01f95b014016e84000003000400000300f03682211b8001000468ca8f20",
};

/** High profile with a scaling matrix, whose second list ends early, in front of 64x48 pixels. */
const withScalingLists = () => {
  const list = "1" + "1".repeat(16); // 16 differences of 0
  const short = "1" + "000010001"; // a difference of -8, which ends the list
  const bits = "01100111" + "01100100" + "00000000" + "00001010" + "1" + "010" + "1" + "1" + "0" + "1" + list + short + "000000" + "1" + "011" + "010" + "0" + "00100" + "011" + "1" + "1" + "0" + "0" + "1";
  return Uint8Array.from(bits.match(/.{1,8}/g), byte => parseInt(byte.padEnd(8, "0"), 2));
};

/** [name, width, height, SPS] */
const SETS = [
  ...Object.entries(DESCRIPTIONS).map(([name, hex]) => [name, 1280, 720, readDescription(bytes(hex)).sps]),
  ["x264, cropped", 1920, 1080, bytes("67640028acb200f0044fcbff80018002080000030008000003019078c19240")],
  ["x264, interlaced", 1920, 1080, bytes("67640028ace401e0113f7ff8001800208000000300800000190f8b1724")],
  ["x264, cropped on two sides", 34, 18, bytes("6742c00ad90d78888c0440000003004000000f03c48992")],
  ["x264, with buffer models", 1280, 720, bytes("6764001facb200a00b77fe000600082000000300200000064c4c001e848003d09c98600f183248")],
  ["scaling lists", 64, 48, withScalingLists()],
];

/** The fields of an SPS as ffmpeg reads them, in order. */
const fieldsOf = sps => {
  const path = save(Uint8Array.from([0, 0, 0, 1, ...sps, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80]), "h264");
  const { stderr } = spawnSync("ffmpeg", ["-hide_banner", "-f", "h264", "-i", path, "-c", "copy", "-bsf:v", "trace_headers", "-f", "null", "-"], { encoding: "utf8", windowsHide: true });
  const from = stderr.indexOf("Sequence Parameter Set");
  return [...stderr.slice(from, stderr.indexOf("Picture Parameter Set", from)).matchAll(/\s([a-z]\w+(?:\[\d+\])*)\s+[01]+ = (-?\d+)/g)].map(([, name, value]) => `${name}=${value}`);
};

for (const [name, width, height, sps] of SETS) {
  test(`relabeled SPS: ${name}`, needsFfmpeg, () => {
    const isVui = field => field.startsWith("vui_parameters_present_flag");
    const before = fieldsOf(sps);
    for (const [colorSpace, matrix] of [["bt709", 1], ["bt601", 6]]) {
      const after = fieldsOf(labelSps(sps, width, height, colorSpace));
      const end = after.findIndex(isVui);
      assert.ok(end > 10);
      assert.deepEqual(after.slice(0, end), before.slice(0, before.findIndex(isVui)), "the fields before the VUI");
      const references = Number(after.find(field => field.startsWith("max_num_ref_frames")).split("=")[1]);
      for (const field of [
        "vui_parameters_present_flag=1", "video_full_range_flag=0", "colour_primaries=1", "transfer_characteristics=13", `matrix_coefficients=${matrix}`,
        "timing_info_present_flag=0", "max_num_reorder_frames=0", `max_dec_frame_buffering=${references}`, "rbsp_stop_one_bit=1",
      ]) assert.ok(after.includes(field), `${field} is not in ${after.slice(end)}`);
      assert.ok(after.slice(after.indexOf("rbsp_stop_one_bit=1") + 1).every(field => field === "rbsp_alignment_zero_bit=0"));
    }
  });
}

test("an SPS that does not fit is refused", () => {
  const { sps } = readDescription(bytes(DESCRIPTIONS["Chrome, software, High"]));
  assert.throws(() => labelSps(sps, 1280, 722, "bt709"), { message: "The browser's encoder returned 1280x720 instead of 1280x722" });
  assert.throws(() => labelSps(sps.subarray(0, 9), 1280, 720, "bt709"), { message: "The browser's encoder returned a damaged SPS" });
  assert.throws(() => labelSps(bytes("677a000abcd94426c044000003000400000300f03c489658"), 64, 64, "bt709"), { message: "The browser's encoder did not return 4:2:0 video" });
});

test("an encoder that says it may reorder frames is refused", () => {
  for (const [name, width, height, sps] of [
    ["Firefox, High", 1280, 720, "6764001fac2cac05005ba10000030001000003003c0da0884538"],
    ["x264", 1280, 720, "6764001facd9405005bbff000300041000000300100000030320f1831960"],
    ["x264, cropped", 1920, 1080, "67640028acd940780227e5c044000003000400000300f03c60c658"],
    ["x264, interlaced", 1920, 1080, "67640028acd94078044fde0220000003002000000783e2c5b2c0"],
    ["x264, with buffer models", 1280, 720, "6764001facd9405005bb0110000003001000000303ce26000f424001e84e4c30078c18cb"],
  ]) assert.throws(() => labelSps(bytes(sps), width, height, "bt709"), { message: "The browser's encoder may reorder frames" }, name);
});

test("descriptions that cannot be used are refused", () => {
  const good = DESCRIPTIONS["Chrome, software, High"];
  for (const [what, bad] of Object.entries({
    empty: "", "Annex B": "0000000167640c1f", "2-byte lengths": good.replace("0164 0c1fff".replace(" ", ""), "01640c1ffd"), "no SPS": good.replace("ffe1", "ffe0"), "cut off": good.slice(0, 40),
  })) assert.throws(() => readDescription(bytes(bad)), { message: "The browser's encoder returned an unusable description" }, what);
});

test("only the slices of a frame are kept", () => {
  const unit = (type, size = 3) => [0, 0, 0, size, type, ...new Array(size - 1).fill(7)];
  // Delimiter, parameter sets, enhancement information, a prefix of a layer, filler
  const extra = [9, 0x67, 0x68, 6, 0x6e, 12].flatMap(type => unit(type));
  assert.deepEqual(keepSlices(Uint8Array.from([...extra, ...unit(0x65, 5), ...unit(0x65)])), { data: Uint8Array.from([...unit(0x65, 5), ...unit(0x65)]), isKey: true });
  assert.deepEqual(keepSlices(Uint8Array.from([...unit(9), ...unit(0x41)])), { data: Uint8Array.from(unit(0x41)), isKey: false });
  assert.throws(() => keepSlices(Uint8Array.from(extra)), /empty frame/);
  assert.throws(() => keepSlices(Uint8Array.from([0, 0, 0, 9, 0x41])), /damaged frame/);
  assert.throws(() => keepSlices(Uint8Array.from([0, 0, 0, 0, 0x41])), /damaged frame/);
  assert.throws(() => keepSlices(Uint8Array.from([0, 0, 1])), /damaged frame/);
});
