/**
 * Pure Web Audio PCM conversion helpers for the Gemini Live API:
 * - Upstream (mic -> Gemini): 16 kHz, 16-bit signed LE mono PCM
 * - Downstream (Gemini -> speaker): 24 kHz, 16-bit signed LE mono PCM
 */

/** Map a normalized Float32 audio sample (-1..1) into signed 16-bit integer PCM range. */
function floatToInt16Sample(value: number): number {
  const clamped = Math.max(-1, Math.min(1, value));
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

/**
 * Stateful streaming downsampler that converts arbitrary browser sample rates
 * (e.g. 44100 Hz or 48000 Hz) to exact 16,000 Hz Int16 LE mono PCM and emits
 * fixed-size ~100 ms chunks (1,600 samples = 3,200 bytes) with no boundary drift.
 */
export class StreamingPcm16Resampler {
  private readonly inputRate: number;
  private readonly targetRate: number;
  private readonly chunkSamples: number;
  private readonly ratio: number;

  private pendingInput: Float32Array = new Float32Array(0);
  private pendingPos = 0;
  private outQueue: number[] = [];

  constructor(
    inputSampleRate: number,
    targetSampleRate = 16000,
    chunkSamples = 1600
  ) {
    this.inputRate = inputSampleRate;
    this.targetRate = targetSampleRate;
    this.chunkSamples = chunkSamples;
    this.ratio = inputSampleRate / targetSampleRate;
  }

  /**
   * Push a Float32 mono mic frame and receive zero or more exact 100 ms
   * 16 kHz Int16 LE PCM ArrayBuffers ready to stream over WebSocket.
   */
  push(frame: Float32Array): ArrayBuffer[] {
    if (frame.length === 0) return [];

    // Combine leftover tail from previous callback with the new frame
    const merged = new Float32Array(this.pendingInput.length + frame.length);
    merged.set(this.pendingInput, 0);
    merged.set(frame, this.pendingInput.length);

    if (this.inputRate === this.targetRate) {
      for (let i = 0; i < merged.length; i += 1) {
        this.outQueue.push(floatToInt16Sample(merged[i] ?? 0));
      }
      this.pendingInput = new Float32Array(0);
      this.pendingPos = 0;
    } else if (this.ratio > 1) {
      // Box-average downsampling across fractional step boundaries (prevents aliasing)
      let pos = this.pendingPos;
      while (pos + this.ratio <= merged.length) {
        const start = Math.floor(pos);
        const end = Math.min(merged.length, Math.ceil(pos + this.ratio));
        let accum = 0;
        let weightSum = 0;
        for (let i = start; i < end; i += 1) {
          const left = Math.max(pos, i);
          const right = Math.min(pos + this.ratio, i + 1);
          const w = Math.max(0, right - left);
          accum += (merged[i] ?? 0) * w;
          weightSum += w;
        }
        const avg = weightSum > 0 ? accum / weightSum : 0;
        this.outQueue.push(floatToInt16Sample(avg));
        pos += this.ratio;
      }

      const consumed = Math.floor(pos);
      this.pendingInput = merged.slice(consumed);
      this.pendingPos = pos - consumed;
    } else {
      // Linear interpolation fallback if a hardware rate is somehow < 16 kHz
      let pos = this.pendingPos;
      while (pos + 1 < merged.length) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const s0 = merged[idx] ?? 0;
        const s1 = merged[idx + 1] ?? s0;
        this.outQueue.push(floatToInt16Sample(s0 + (s1 - s0) * frac));
        pos += this.ratio;
      }
      const consumed = Math.floor(pos);
      this.pendingInput = merged.slice(consumed);
      this.pendingPos = pos - consumed;
    }

    const chunks: ArrayBuffer[] = [];
    while (this.outQueue.length >= this.chunkSamples) {
      chunks.push(this.drainSamples(this.chunkSamples));
    }
    return chunks;
  }

  /**
   * Flush any remaining buffered samples immediately (e.g. on "Done Speaking" or mute).
   */
  flush(): ArrayBuffer | null {
    if (this.outQueue.length === 0) {
      this.pendingInput = new Float32Array(0);
      this.pendingPos = 0;
      return null;
    }
    const buf = this.drainSamples(this.outQueue.length);
    this.pendingInput = new Float32Array(0);
    this.pendingPos = 0;
    return buf;
  }

  reset(): void {
    this.pendingInput = new Float32Array(0);
    this.pendingPos = 0;
    this.outQueue = [];
  }

  private drainSamples(count: number): ArrayBuffer {
    const outBuffer = new ArrayBuffer(count * 2);
    const view = new Int16Array(outBuffer);
    for (let i = 0; i < count; i += 1) {
      view[i] = this.outQueue[i] ?? 0;
    }
    this.outQueue.splice(0, count);
    return outBuffer;
  }
}

/** Convert little-endian 24 kHz Int16 PCM bytes from Gemini into Web Audio Float32 samples. */
export function int16PcmToFloat32(buffer: ArrayBuffer): Float32Array {
  const sampleCount = Math.floor(buffer.byteLength / 2);
  const float32 = new Float32Array(sampleCount);
  const view = new DataView(buffer);

  for (let i = 0; i < sampleCount; i += 1) {
    const int16 = view.getInt16(i * 2, true);
    float32[i] = int16 / 0x8000;
  }

  return float32;
}

/** Compute a scaled RMS loudness value (0..1) used to animate waveform and avatar visualizers. */
export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / samples.length);
  // Amplify subtle voice levels slightly so visualizers feel responsive
  return Math.min(1, rms * 3.8);
}

/** Convert an HTTP(S) FastAPI base URL into a matching WS(S) URL for `/ws/interview`. */
export function getWebSocketUrl(backendHttpUrl: string, path: string): string {
  const base = backendHttpUrl.replace(/\/$/, "");
  const wsBase = base
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  return `${wsBase}${path.startsWith("/") ? path : `/${path}`}`;
}
