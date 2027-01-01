import { describe, expect, it } from 'vitest'
import {
  WAVE_FBANK_BINS,
  WAVE_FBANK_HOP,
  WAVE_FBANK_MELS,
  WAVE_FBANK_SAMPLE_RATE,
  speechbrainFbank,
} from '../../src/domain/waveFbank'

function referenceSignal(): Float32Array {
  const samples = new Float32Array(8000)
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / WAVE_FBANK_SAMPLE_RATE) * (i < 4000 ? 1 : 0.3)
  }
  return samples
}

describe('SpeechBrain-compatible VoxLingua filterbank', () => {
  it('matches reference 60-bin log-mel values from the SpeechBrain formulas', () => {
    const features = speechbrainFbank(referenceSignal())
    expect(features.frames).toBe(51)
    expect(features.bins).toBe(WAVE_FBANK_MELS)
    expect(features.bins).toBe(60)
    expect(features.data.length).toBe(51 * 60)
    const first = Array.from(features.data.slice(0, 8))
    const expectedFirst = [6.72747, 7.93898, 8.78124, 8.43536, 11.03445, 10.29894, 12.53705, 13.33705]
    for (const [index, value] of expectedFirst.entries()) expect(first[index]).toBeCloseTo(value, 4)
    const last = Array.from(features.data.slice(features.data.length - 8))
    const expectedLast = [-33.59311, -33.87383, -34.07476, -34.26321, -34.38058, -34.45965, -34.4655, -34.40397]
    for (const [index, value] of expectedLast.entries()) expect(last[index]).toBeCloseTo(value, 4)
    const frame25 = Array.from(features.data.slice(25 * 60, 25 * 60 + 4))
    const expectedFrame25 = [3.62944, 4.84094, 5.6832, 5.33732]
    for (const [index, value] of expectedFrame25.entries()) expect(frame25[index]).toBeCloseTo(value, 4)
  })

  it('centers with 200 zero samples, uses a 10 ms hop and handles silence', () => {
    const tenSeconds = new Float32Array(WAVE_FBANK_SAMPLE_RATE * 10)
    const features = speechbrainFbank(tenSeconds)
    expect(features.frames).toBe(1 + (WAVE_FBANK_SAMPLE_RATE * 10) / WAVE_FBANK_HOP)
    expect(features.frames).toBe(1001)
    expect(features.data.every((value) => value === -100)).toBe(true)
    expect(speechbrainFbank(new Float32Array(0))).toEqual({
      frames: 0,
      bins: WAVE_FBANK_MELS,
      data: new Float32Array(0),
    })
    expect(WAVE_FBANK_BINS).toBe(201)
  })
})
