/**
 * SpeechBrain-compatible 60-bin log-mel filterbank features for the VoxLingua107
 * ECAPA ONNX model. Pure TypeScript, no DOM/network: 16 kHz mono, 25 ms periodic
 * Hamming window, 10 ms hop, n_fft 400 centered with zero padding (200 samples),
 * power spectrum, 60 triangular mel filters (0..8000 Hz), 10 log10(clamp(x, 1e-10))
 * and a sequence-wide 80 dB floor. Matches speechbrain.lobes.features.Fbank.
 */
export const WAVE_FBANK_SAMPLE_RATE = 16_000
export const WAVE_FBANK_FFT = 400
export const WAVE_FBANK_WINDOW = 400
export const WAVE_FBANK_HOP = 160
export const WAVE_FBANK_MELS = 60
export const WAVE_FBANK_BINS = 201

export interface WaveFbankFeatures {
  frames: number
  bins: number
  data: Float32Array
}

interface FbankPlan {
  window: Float64Array
  filters: Float64Array
  chirpRe: Float64Array
  chirpIm: Float64Array
  bFftRe: Float64Array
  bFftIm: Float64Array
  size: number
}

const FFT_SIZE = 1024 // next power of two >= 2 * 400 - 1
let cachedPlan: FbankPlan | null = null

function toMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700)
}

function toHz(mel: number): number {
  return 700 * (10 ** (mel / 2595) - 1)
}

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i] ?? 0
      re[i] = re[j] ?? 0
      re[j] = tr
      const ti = im[i] ?? 0
      im[i] = im[j] ?? 0
      im[j] = ti
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / len
    const wLenRe = Math.cos(angle)
    const wLenIm = Math.sin(angle)
    const half = len >> 1
    for (let start = 0; start < n; start += len) {
      let wRe = 1
      let wIm = 0
      for (let j = 0; j < half; j++) {
        const even = start + j
        const odd = even + half
        const oddRe = re[odd] ?? 0
        const oddIm = im[odd] ?? 0
        const vRe = oddRe * wRe - oddIm * wIm
        const vIm = oddRe * wIm + oddIm * wRe
        const uRe = re[even] ?? 0
        const uIm = im[even] ?? 0
        re[even] = uRe + vRe
        im[even] = uIm + vIm
        re[odd] = uRe - vRe
        im[odd] = uIm - vIm
        const nextRe = wRe * wLenRe - wIm * wLenIm
        wIm = wRe * wLenIm + wIm * wLenRe
        wRe = nextRe
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] = (re[i] ?? 0) / n
      im[i] = (im[i] ?? 0) / n
    }
  }
}

function buildPlan(): FbankPlan {
  const window = new Float64Array(WAVE_FBANK_WINDOW)
  for (let n = 0; n < WAVE_FBANK_WINDOW; n++) {
    window[n] = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / WAVE_FBANK_WINDOW)
  }

  const melCount = WAVE_FBANK_MELS + 2
  const melPoints = new Float64Array(melCount)
  const melStart = toMel(0)
  const melEnd = toMel(WAVE_FBANK_SAMPLE_RATE / 2)
  for (let i = 0; i < melCount; i++) {
    melPoints[i] = melStart + ((melEnd - melStart) * i) / (melCount - 1)
  }
  const hz = new Float64Array(melCount)
  for (let i = 0; i < melCount; i++) hz[i] = toHz(melPoints[i] ?? 0)
  const filters = new Float64Array(WAVE_FBANK_MELS * WAVE_FBANK_BINS)
  for (let m = 0; m < WAVE_FBANK_MELS; m++) {
    const central = hz[m + 1] ?? 0
    // SpeechBrain uses the lower mel interval as the triangular filter's half-band.
    const band = central - (hz[m] ?? 0)
    for (let k = 0; k < WAVE_FBANK_BINS; k++) {
      const freq = ((WAVE_FBANK_SAMPLE_RATE / 2) * k) / (WAVE_FBANK_BINS - 1)
      const slope = (freq - central) / band
      filters[m * WAVE_FBANK_BINS + k] = Math.max(0, Math.min(slope + 1, 1 - slope))
    }
  }

  const chirpRe = new Float64Array(WAVE_FBANK_FFT)
  const chirpIm = new Float64Array(WAVE_FBANK_FFT)
  for (let n = 0; n < WAVE_FBANK_FFT; n++) {
    const angle = (Math.PI * ((n * n) % (2 * WAVE_FBANK_FFT))) / WAVE_FBANK_FFT
    chirpRe[n] = Math.cos(angle)
    chirpIm[n] = -Math.sin(angle)
  }
  const bRe = new Float64Array(FFT_SIZE)
  const bIm = new Float64Array(FFT_SIZE)
  bRe[0] = 1
  for (let n = 1; n < WAVE_FBANK_FFT; n++) {
    const re = chirpRe[n] ?? 0
    const im = -(chirpIm[n] ?? 0)
    bRe[n] = re
    bIm[n] = im
    bRe[FFT_SIZE - n] = re
    bIm[FFT_SIZE - n] = im
  }
  fft(bRe, bIm, false)

  return {
    window,
    filters,
    chirpRe,
    chirpIm,
    bFftRe: bRe,
    bFftIm: bIm,
    size: FFT_SIZE,
  }
}

function plan(): FbankPlan {
  if (!cachedPlan) cachedPlan = buildPlan()
  return cachedPlan
}

/** Returns 60-bin log-mel features in [frames][60] row-major float32 order. */
export function speechbrainFbank(samples: Float32Array): WaveFbankFeatures {
  const frames = samples.length === 0 ? 0 : 1 + Math.floor(samples.length / WAVE_FBANK_HOP)
  if (frames === 0) return { frames: 0, bins: WAVE_FBANK_MELS, data: new Float32Array(0) }
  const { window, filters, chirpRe, chirpIm, bFftRe, bFftIm, size } = plan()
  const frame = new Float64Array(WAVE_FBANK_WINDOW)
  const aRe = new Float64Array(size)
  const aIm = new Float64Array(size)
  const power = new Float64Array(WAVE_FBANK_BINS)
  const mels = new Float64Array(frames * WAVE_FBANK_MELS)
  let maxDb = -Infinity

  for (let t = 0; t < frames; t++) {
    const start = t * WAVE_FBANK_HOP - WAVE_FBANK_FFT / 2
    for (let j = 0; j < WAVE_FBANK_WINDOW; j++) {
      const index = start + j
      const value = index >= 0 && index < samples.length ? (samples[index] ?? 0) : 0
      frame[j] = value * (window[j] ?? 0)
    }
    aRe.fill(0)
    aIm.fill(0)
    for (let n = 0; n < WAVE_FBANK_FFT; n++) {
      const value = frame[n] ?? 0
      aRe[n] = value * (chirpRe[n] ?? 0)
      aIm[n] = value * (chirpIm[n] ?? 0)
    }
    fft(aRe, aIm, false)
    for (let k = 0; k < size; k++) {
      const re = aRe[k] ?? 0
      const im = aIm[k] ?? 0
      const br = bFftRe[k] ?? 0
      const bi = bFftIm[k] ?? 0
      aRe[k] = re * br - im * bi
      aIm[k] = re * bi + im * br
    }
    fft(aRe, aIm, true)
    for (let k = 0; k < WAVE_FBANK_BINS; k++) {
      const re = aRe[k] ?? 0
      const im = aIm[k] ?? 0
      const cr = chirpRe[k] ?? 0
      const ci = chirpIm[k] ?? 0
      const xr = cr * re - ci * im
      const xi = cr * im + ci * re
      power[k] = xr * xr + xi * xi
    }
    const base = t * WAVE_FBANK_MELS
    for (let m = 0; m < WAVE_FBANK_MELS; m++) {
      let sum = 0
      const offset = m * WAVE_FBANK_BINS
      for (let k = 0; k < WAVE_FBANK_BINS; k++) sum += (power[k] ?? 0) * (filters[offset + k] ?? 0)
      const db = 10 * Math.log10(Math.max(sum, 1e-10))
      mels[base + m] = db
      if (db > maxDb) maxDb = db
    }
  }

  const floor = maxDb - 80
  const data = new Float32Array(mels.length)
  for (let i = 0; i < mels.length; i++) data[i] = Math.max(mels[i] ?? 0, floor)
  return { frames, bins: WAVE_FBANK_MELS, data }
}
