// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// One GPU device for all encoders of a page. Compiling the shaders takes a second or more, so
// encoders of the same size share them, and only the first one has to wait.
import type { ColorSpace } from "../types.js";
import { createBindings, createPasses, type Pass } from "./shaders.js";

export interface Program {
  pipeline: GPUComputePipeline;
  layout: GPUBindGroupLayout;
  /** What to bind, in order. */
  names: string[];
}

export interface Programs {
  passes: Record<string, Pass>;
  programs: Map<string, Program>;
}

export interface SharedDevice {
  device: GPUDevice;
  /** Undefined until the device is lost. */
  lost?: Error;
  /** Called with the reason when it is lost. */
  listeners: Set<(error: Error) => void>;
  compiled: Map<string, Promise<Programs>>;
}

/** Sizes whose shaders are kept. */
const MAX_COMPILED = 8;

let shared: Promise<SharedDevice> | undefined;

const open = async (): Promise<SharedDevice> => {
  // Chromium on Windows ignores the preference, and prints a warning about it.
  const { userAgentData } = navigator as Navigator & { userAgentData?: { platform: string } };
  const adapter = await navigator.gpu.requestAdapter(userAgentData?.platform === "Windows" ? {} : { powerPreference: "high-performance" });
  if (!adapter) throw new Error("the browser found no graphics card that it can use");
  if (adapter.info?.isFallbackAdapter) throw new Error("the browser has only a software renderer here, which is far slower than the other backends");
  const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
  const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize, maxBufferSize } });
  const result: SharedDevice = { device, listeners: new Set(), compiled: new Map() };
  device.lost.then(({ message }) => {
    shared = undefined; // The next encoder gets a new one.
    result.lost = new Error(`The graphics card was lost while encoding, and its frames with it. Start the video again, or use the backend "wasm".${message ? ` (${message})` : ""}`);
    result.listeners.forEach(listener => listener(result.lost!));
  });
  return result;
};

export const openDevice = (): Promise<SharedDevice> => {
  if (!shared) {
    const opened = open();
    shared = opened;
    // Allow another attempt after a failure.
    opened.catch(() => { if (shared === opened) shared = undefined; });
  }
  return shared;
};

const compile = async (device: GPUDevice, width: number, height: number, colorSpace: ColorSpace): Promise<Programs> => {
  const passes = createPasses(width, height, colorSpace);
  const { maxComputeWorkgroupsPerDimension } = device.limits;
  if (Object.values(passes).some(({ groups }) => Math.max(...groups) > maxComputeWorkgroupsPerDimension)) {
    throw new RangeError(`${width}x${height} is too large for WebGPU`);
  }
  const programs = new Map<string, Program>();
  await Promise.all(Object.entries(passes).map(async ([name, pass]) => {
    const { code, entries, buffers: names } = createBindings(pass.bindings);
    const layout = device.createBindGroupLayout({ entries });
    const module = device.createShaderModule({ label: name, code: `${code}\n${pass.code}` });
    const pipeline = await device.createComputePipelineAsync({
      label: name,
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module },
    });
    programs.set(name, { pipeline, layout, names });
  }));
  return { passes, programs };
};

export const getPrograms = ({ device, compiled }: SharedDevice, width: number, height: number, colorSpace: ColorSpace): Promise<Programs> => {
  const key = [width, height, colorSpace].join();
  const programs = compiled.get(key) ?? compile(device, width, height, colorSpace);
  compiled.delete(key);
  compiled.set(key, programs); // The last ones are those used most recently.
  programs.catch(() => compiled.delete(key));
  if (compiled.size > MAX_COMPILED) compiled.delete(compiled.keys().next().value!);
  return programs;
};
