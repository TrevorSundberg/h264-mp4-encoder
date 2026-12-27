// The worker with a VideoEncoder that misbehaves on purpose. In the query:
//   only=prefer-hardware|prefer-software   the other kind is not supported
//   slow                                   our own encoder claims to be slow, so that "auto" uses the browser's
//   fault=error|throw|swap|drop|mute and at=N: what goes wrong, from frame N on
const options = new URLSearchParams(location.search);
const [fault, at] = [options.get("fault"), Number(options.get("at"))];
const Real = VideoEncoder;

self.VideoEncoder = class {
  static async isConfigSupported(config) {
    const only = options.get("only");
    return only && config.hardwareAcceleration !== only ? { supported: false, config } : Real.isConfigSupported(config);
  }
  constructor({ output, error }) {
    // Only the video is broken. The frames that measure an encoder last a millisecond.
    this.isVideo = false;
    let [submitted, received, delayed] = [0, 0, undefined];
    this.count = () => submitted++;
    this.real = new Real({
      error,
      output: (...chunk) => {
        const index = this.isVideo ? received++ : -1;
        if (index < 0 || index < at || !fault) return output(...chunk);
        if (fault === "error" && index === at) return error(new DOMException("The GPU process crashed", "EncodingError"));
        if (fault === "mute" || (fault === "drop" && index === at)) return;
        if (fault === "swap" && index === at) return void (delayed = chunk);
        output(...chunk);
        if (delayed) output(...delayed);
        delayed = undefined;
      },
    });
  }
  get state() { return this.real.state; }
  get encodeQueueSize() { return this.real.encodeQueueSize; }
  set ondequeue(callback) { this.real.ondequeue = callback; }
  configure(config) { this.real.configure(config); }
  encode(frame, settings) {
    this.isVideo = frame.duration > 1000;
    if (this.isVideo && fault === "throw" && this.count() === at) throw new TypeError("The frame is refused");
    this.real.encode(frame, settings);
  }
  flush() { return this.real.flush(); }
  close() { this.real.close(); }
};

if (options.has("slow")) {
  const post = self.postMessage.bind(self);
  self.postMessage = (message, transfer) => post(message.type === "measured" ? { ...message, milliseconds: 1e6 } : message, transfer);
}
importScripts("/package/dist/worker.js");
