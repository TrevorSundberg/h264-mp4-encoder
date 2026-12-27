// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// One interface over browser workers and Node's worker_threads. The worker script is a string
// built into the library, so there is no second file for a bundler or CDN to find.
import workerScript from "virtual:worker";
import type { WorkerEncoderOptions } from "./types.js";

export interface Thread<Request> {
  postMessage(message: Request, transfer: Transferable[]): void;
  terminate(): void;
}

export const spawn = <Request, Response>(
  source: WorkerEncoderOptions["worker"],
  onMessage: (message: Response) => void,
  onError: (error: Error) => void,
): Thread<Request> => {
  // Looked up at run time instead of imported, so that bundlers for the web never see it.
  const node = globalThis.process?.getBuiltinModule?.("node:worker_threads");
  if (node && typeof source !== "function") {
    const worker = source ? new node.Worker(source) : new node.Worker(workerScript, { eval: true });
    worker.on("message", onMessage);
    worker.on("error", error => onError(error as Error));
    return {
      postMessage: (message, transfer) => worker.postMessage(message, transfer as never),
      terminate: () => void worker.terminate(),
    };
  }

  let worker: Worker;
  if (typeof source === "function") {
    worker = source();
  } else if (source) {
    worker = new Worker(source);
  } else {
    const url = URL.createObjectURL(new Blob([workerScript], { type: "text/javascript" }));
    worker = new Worker(url);
    // The fetch of the script has already begun in the steps of the constructor.
    URL.revokeObjectURL(url);
  }
  worker.onmessage = (event: MessageEvent<Response>) => onMessage(event.data);
  worker.onmessageerror = () => onError(new Error("A message from the worker could not be read"));
  worker.onerror = event => {
    event.preventDefault();
    onError(
      new Error(
        event.message ||
          "The worker could not start. If a Content-Security-Policy blocks blob: workers, host h264-mp4-encoder/worker yourself and pass its URL as the worker option.",
      ),
    );
  };
  return {
    postMessage: (message, transfer) => worker.postMessage(message, transfer),
    terminate: () => worker.terminate(),
  };
};
