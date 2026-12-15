export const PITCH_SHIFTER_WORKLET_NAME = 'SpotiMobai-pitch-shifter';

/**
 * Self-contained stereo dual-window Hann-modulated delay pitch shifter
 * AudioWorkletProcessor. Runs off the main thread on the Web Audio rendering
 * thread with zero-latency true bypass when pitchRatio ~= 1.0.
 */
export const PITCH_SHIFTER_WORKLET_CODE = `
class SpotiMobaiPitchShifterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: 'pitchRatio',
        defaultValue: 1.0,
        minValue: 0.5,
        maxValue: 2.0,
        automationRate: 'k-rate',
      },
    ];
  }

  constructor() {
    super();
    this.bufSize = 8192;
    this.bufMask = this.bufSize - 1;
    this.windowSize = 2400; // 50ms at 48 kHz
    this.buffers = [new Float32Array(this.bufSize), new Float32Array(this.bufSize)];
    this.writeIndex = 0;
    this.phase = 0;
    this.smoothedRatio = 1.0;
  }

  readHermite(buf, readPos) {
    const mask = this.bufMask;
    const i1 = Math.floor(readPos);
    const frac = readPos - i1;
    const y0 = buf[(i1 - 1) & mask];
    const y1 = buf[i1 & mask];
    const y2 = buf[(i1 + 1) & mask];
    const y3 = buf[(i1 + 2) & mask];
    const c0 = y1;
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * frac + c2) * frac + c1) * frac + c0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !output || output.length === 0) return true;

    const targetRatio = parameters.pitchRatio[0] ?? 1.0;
    this.smoothedRatio += (targetRatio - this.smoothedRatio) * 0.25;
    if (Math.abs(this.smoothedRatio - targetRatio) < 0.0002) {
      this.smoothedRatio = targetRatio;
    }

    const numChannels = Math.min(output.length, 2);
    const frames = output[0].length;

    // Zero-latency true bypass when pitch shift is inactive
    if (Math.abs(this.smoothedRatio - 1.0) < 0.0005) {
      for (let ch = 0; ch < numChannels; ch++) {
        const inp = input[ch] || input[0];
        const out = output[ch];
        const ring = this.buffers[ch];
        if (!inp) {
          out.fill(0);
          continue;
        }
        let wi = this.writeIndex;
        for (let i = 0; i < frames; i++) {
          const sample = inp[i];
          ring[wi] = sample;
          out[i] = sample;
          wi = (wi + 1) & this.bufMask;
        }
      }
      this.writeIndex = (this.writeIndex + frames) & this.bufMask;
      return true;
    }

    const phaseStep = (1.0 - this.smoothedRatio) / this.windowSize;
    const mask = this.bufMask;
    const win = this.windowSize;
    const twoPi = Math.PI * 2;
    let wi = this.writeIndex;
    let ph = this.phase;

    const inL = input[0];
    const inR = input[1] || input[0];
    const outL = output[0];
    const outR = numChannels > 1 ? output[1] : null;
    const ringL = this.buffers[0];
    const ringR = this.buffers[1];

    for (let i = 0; i < frames; i++) {
      const sL = inL ? inL[i] : 0;
      const sR = inR ? inR[i] : 0;
      ringL[wi] = sL;
      ringR[wi] = sR;

      const ph1 = ph;
      let ph2 = ph + 0.5;
      if (ph2 >= 1.0) ph2 -= 1.0;

      const d1 = ph1 * win + 64;
      const d2 = ph2 * win + 64;

      // Raised-cosine Hann weights: w1 + w2 === 1.0 for every phase
      const w1 = 0.5 * (1.0 - Math.cos(twoPi * ph1));
      const w2 = 1.0 - w1;

      const pos1 = wi - d1 + this.bufSize;
      const pos2 = wi - d2 + this.bufSize;

      outL[i] = this.readHermite(ringL, pos1) * w1 + this.readHermite(ringL, pos2) * w2;
      if (outR) {
        outR[i] = this.readHermite(ringR, pos1) * w1 + this.readHermite(ringR, pos2) * w2;
      }

      wi = (wi + 1) & mask;
      ph += phaseStep;
      if (ph >= 1.0) ph -= 1.0;
      else if (ph < 0.0) ph += 1.0;
    }

    this.writeIndex = wi;
    this.phase = ph;
    return true;
  }
}

registerProcessor('${PITCH_SHIFTER_WORKLET_NAME}', SpotiMobaiPitchShifterProcessor);
`;
