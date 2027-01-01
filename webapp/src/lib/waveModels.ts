/**
 * Local lazy runtime for the Wave classifiers. The same-origin versioned
 * package holds transformers.js 3.5.2 and ORT Web assets plus the verified
 * model weights; every fetch stays on the page's origin and remote model
 * fallback is forbidden (`allowRemoteModels = false`). The package is
 * prepared by `scripts/prepare-wave-models.mjs` at publish time and served by
 * Host from its web root (and by the hosted site from its own origin).
 */
import {
  AST_CLASS_LABELS,
  MMS_LANGUAGE_CODES,
  WAVE_ADAPTERS,
  WAVE_MODEL_PACKAGE_DIR,
  WAVE_MODEL_PACKAGE_FORMAT,
  WAVE_MODEL_PACKAGE_VERSION,
  buildWaveClassifierSignals,
  compactAstResult,
  compactMmsResult,
  selectMmsWindowIndexes,
  validateWaveCompactResult,
  waveAdapter,
  type WaveClassifierAdapterId,
  type WaveClassifierSignals,
  type WaveCompactResult,
  type WaveModelDtype,
} from '../domain/waveClassifiers'

const TRANSFORMERS_VERSION = '3.5.2'

type TransformersProcessor = (
  audio: Float32Array,
  options?: Record<string, unknown>,
) => Promise<Record<string, unknown>>

interface TransformersTensor {
  data: Float32Array | number[]
  dims?: number[]
}

interface TransformersModel {
  (inputs: Record<string, unknown>): Promise<{ logits?: TransformersTensor }>
  config?: { id2label?: Record<string, string> }
  dispose?: () => void | Promise<void>
}

interface TransformersRuntime {
  env: {
    allowLocalModels: boolean
    allowRemoteModels: boolean
    localModelPath: string
    useBrowserCache: boolean
    backends?: {
      onnx?: {
        wasm?: {
          wasmPaths?: string | { mjs?: string; wasm?: string }
          proxy?: boolean
          numThreads?: number
        }
      }
    }
  }
  AutoProcessor: {
    from_pretrained: (id: string, options?: Record<string, unknown>) => Promise<TransformersProcessor>
  }
  AutoModelForAudioClassification: {
    from_pretrained: (id: string, options?: Record<string, unknown>) => Promise<TransformersModel>
  }
}

export type WaveModelErrorCode =
  | 'wasm-blocked'
  | 'no-backend'
  | 'package-missing'
  | 'package-invalid'
  | 'runtime-missing'
  | 'model-unavailable'
  | 'load-failed'
  | 'run-failed'

export class WaveModelError extends Error {
  readonly code: WaveModelErrorCode
  constructor(code: WaveModelErrorCode, message: string) {
    super(message)
    this.name = 'WaveModelError'
    this.code = code
  }
}

export interface WaveBackendProbe {
  backend: 'wasm' | 'webgpu' | 'unavailable'
  wasmCompile: boolean
  webgpuAdapter: boolean
  reason?: 'wasm-blocked' | 'no-backend'
  detail?: string
}

export interface WaveModelsStatus extends WaveBackendProbe {
  available: boolean
  packageBase: string
  packageVersion?: number
  models: string[]
  detail?: string
}

export interface WaveModelAdapterHandle {
  readonly id: WaveClassifierAdapterId
  readonly descriptor: (typeof WAVE_ADAPTERS)[number]
  load(): Promise<void>
  run(samples: Float32Array, window?: number): Promise<WaveCompactResult>
  dispose(): Promise<void>
  isLoaded(): boolean
}

export interface WaveAudioClassification {
  ast: WaveCompactResult[]
  mms: WaveCompactResult[]
  signals: WaveClassifierSignals
  backend: WaveBackendProbe
  adapterErrors: Partial<Record<WaveClassifierAdapterId, string>>
}

interface PackageModelEntry {
  id: WaveClassifierAdapterId
  repository: string
  revision: string
  dtype: WaveModelDtype
  files?: { path?: string; sha256?: string; bytes?: number }[]
}

interface PackageManifest {
  format: string
  version: number
  runtime?: { name?: string; version?: string }
  models?: PackageModelEntry[]
}

interface LoadedModel {
  processor: TransformersProcessor
  model: TransformersModel
}

let packageBaseOverride: URL | null = null
let packageManifestPromise: Promise<PackageManifest> | null = null
let runtimePromise: Promise<TransformersRuntime> | null = null
const loadedModels = new Map<WaveClassifierAdapterId, LoadedModel>()
const loadingModels = new Map<WaveClassifierAdapterId, Promise<LoadedModel>>()
let activeManifest: PackageManifest | null = null

/** Overrides the package root only for tests/tools; production uses the app's relative path. */
export function setWavePackageBase(url: URL | string | null): void {
  packageBaseOverride = url === null ? null : new URL(url, document.baseURI)
  packageManifestPromise = null
  runtimePromise = null
  activeManifest = null
}

export function wavePackageBase(): URL {
  if (packageBaseOverride) return packageBaseOverride
  return new URL(WAVE_MODEL_PACKAGE_DIR, document.baseURI)
}

function sameOriginUrl(base: URL, path: string): URL {
  const url = new URL(path, base)
  if (typeof location !== 'undefined' && url.origin !== location.origin)
    throw new WaveModelError('package-invalid', `Wave model asset must stay same-origin: ${url.href}`)
  return url
}

function canCompileWasm(): boolean {
  if (typeof WebAssembly === 'undefined') return false
  try {
    new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    return true
  } catch {
    return false
  }
}

/** Gates accept both WebAssembly and ORT WebGPU only if the browser lets WebAssembly compile; ORT 1.22 needs it for both. */
export async function probeWaveBackend(): Promise<WaveBackendProbe> {
  const wasmCompile = canCompileWasm()
  let webgpuAdapter = false
  try {
    const nav = navigator as unknown as { gpu?: { requestAdapter?: () => Promise<unknown> } }
    const gpu = nav.gpu
    if (gpu && typeof gpu.requestAdapter === 'function') {
      webgpuAdapter = Boolean(await gpu.requestAdapter())
    }
  } catch {
    webgpuAdapter = false
  }
  if (wasmCompile) return { backend: 'wasm', wasmCompile: true, webgpuAdapter }
  return {
    backend: 'unavailable',
    wasmCompile: false,
    webgpuAdapter,
    reason: webgpuAdapter ? 'wasm-blocked' : 'no-backend',
    detail: webgpuAdapter
      ? 'WebAssembly compilation is blocked by the page CSP; ORT Web and its WebGPU backend need it, so no audio backend is available.'
      : 'No available audio backend: WebAssembly is blocked by the page CSP and WebGPU is unavailable.',
  }
}

async function fetchManifest(): Promise<PackageManifest> {
  const base = wavePackageBase()
  const url = sameOriginUrl(base, 'manifest.json')
  let response: Response
  try {
    response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
  } catch (error) {
    throw new WaveModelError('package-missing', `Wave model package is unavailable: ${errorMessage(error)}`)
  }
  if (!response.ok)
    throw new WaveModelError('package-missing', `Wave model package manifest is missing (${response.status}).`)
  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new WaveModelError('package-invalid', 'Wave model package manifest is not JSON.')
  }
  const manifest = validateManifest(data)
  activeManifest = manifest
  return manifest
}

async function loadManifest(): Promise<PackageManifest> {
  if (!packageManifestPromise) {
    packageManifestPromise = fetchManifest().catch((error: unknown) => {
      packageManifestPromise = null
      throw error
    })
  }
  return packageManifestPromise
}

function validateManifest(value: unknown): PackageManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new WaveModelError('package-invalid', 'Wave model package manifest is not an object.')
  const record = value as Record<string, unknown>
  if (record.format !== WAVE_MODEL_PACKAGE_FORMAT)
    throw new WaveModelError('package-invalid', 'Wave model package format does not match.')
  if (record.version !== WAVE_MODEL_PACKAGE_VERSION)
    throw new WaveModelError('package-invalid', `Unsupported wave model package version: ${String(record.version)}`)
  const runtime = record.runtime as { name?: unknown; version?: unknown } | undefined
  if (!runtime || runtime.name !== 'transformers' || runtime.version !== TRANSFORMERS_VERSION)
    throw new WaveModelError(
      'package-invalid',
      `Wave model package runtime must be transformers ${TRANSFORMERS_VERSION}.`,
    )
  if (!Array.isArray(record.models))
    throw new WaveModelError('package-invalid', 'Wave model package has no models list.')
  const models: PackageModelEntry[] = []
  for (const entry of record.models) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new WaveModelError('package-invalid', 'Wave model package entry is not an object.')
    const item = entry as Record<string, unknown>
    const adapter = item.id
    if (typeof adapter !== 'string' || !WAVE_ADAPTERS.some((descriptor) => descriptor.id === adapter))
      throw new WaveModelError('package-invalid', `Unknown wave adapter in package: ${String(adapter)}`)
    const descriptor = waveAdapter(adapter as WaveClassifierAdapterId)
    if (item.repository !== descriptor.modelRepository || item.revision !== descriptor.modelRevision)
      throw new WaveModelError('package-invalid', `Package model ${adapter} does not match the pinned revision.`)
    if (item.dtype !== descriptor.dtype)
      throw new WaveModelError('package-invalid', `Package model ${adapter} does not match the pinned dtype.`)
    models.push(item as unknown as PackageModelEntry)
  }
  return {
    format: WAVE_MODEL_PACKAGE_FORMAT,
    version: WAVE_MODEL_PACKAGE_VERSION,
    runtime: { name: 'transformers', version: TRANSFORMERS_VERSION },
    models,
  }
}

async function loadRuntime(): Promise<TransformersRuntime> {
  if (runtimePromise) return runtimePromise
  runtimePromise = (async () => {
    const base = wavePackageBase()
    await loadManifest()
    const runtimeUrl = sameOriginUrl(base, 'runtime/transformers.min.js')
    let imported: unknown
    try {
      imported = await import(/* @vite-ignore */ runtimeUrl.href)
    } catch (error) {
      throw new WaveModelError('runtime-missing', `Cannot load local transformers.js runtime: ${errorMessage(error)}`)
    }
    if (typeof imported !== 'object' || imported === null)
      throw new WaveModelError('runtime-missing', 'Local transformers.js runtime has no module exports.')
    const candidate = imported as Partial<TransformersRuntime>
    if (
      !candidate.env ||
      typeof candidate.AutoProcessor?.from_pretrained !== 'function' ||
      typeof candidate.AutoModelForAudioClassification?.from_pretrained !== 'function'
    )
      throw new WaveModelError('runtime-missing', 'Local transformers.js runtime has no expected exports.')
    const mod = candidate as TransformersRuntime
    mod.env.allowLocalModels = true
    mod.env.allowRemoteModels = false
    mod.env.localModelPath = new URL('weights/', base).href
    mod.env.useBrowserCache = true
    const onnxWasm = mod.env.backends?.onnx?.wasm
    if (onnxWasm) {
      onnxWasm.wasmPaths = {
        mjs: sameOriginUrl(base, 'runtime/ort-wasm-simd-threaded.jsep.mjs').href,
        wasm: sameOriginUrl(base, 'runtime/ort-wasm-simd-threaded.jsep.wasm').href,
      }
      onnxWasm.proxy = false
      onnxWasm.numThreads = 1
    }
    return mod
  })()
  try {
    return await runtimePromise
  } catch (error) {
    runtimePromise = null
    throw error
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function assertModelLabels(id: WaveClassifierAdapterId, model: TransformersModel): void {
  const labels = model.config?.id2label
  const descriptor = waveAdapter(id)
  if (!labels) throw new WaveModelError('load-failed', `${id}: model has no id2label.`)
  const count = Object.keys(labels).length
  if (count !== descriptor.labelCount)
    throw new WaveModelError('load-failed', `${id}: expected ${descriptor.labelCount} labels, got ${count}.`)
  if (id === 'ast-audioset') {
    for (const [rawId, name] of Object.entries(AST_CLASS_LABELS)) {
      if (labels[rawId] !== name)
        throw new WaveModelError(
          'load-failed',
          `AST label ${rawId} mismatch: expected ${name}, got ${String(labels[rawId])}.`,
        )
    }
  } else {
    const expected: Record<string, string> = { '2': 'eng', '26': 'rus' }
    for (const [rawId, name] of Object.entries(expected)) {
      if (labels[rawId] !== name)
        throw new WaveModelError(
          'load-failed',
          `MMS label ${rawId} mismatch: expected ${name}, got ${String(labels[rawId])}.`,
        )
    }
    for (const [rawId, code] of MMS_LANGUAGE_CODES.entries()) {
      if (labels[String(rawId)] !== code)
        throw new WaveModelError('load-failed', `MMS label ${rawId} mismatch: expected ${code}.`)
    }
  }
}

async function loadAdapterModel(id: WaveClassifierAdapterId): Promise<LoadedModel> {
  const existing = loadedModels.get(id)
  if (existing) return existing
  const pending = loadingModels.get(id)
  if (pending) return pending
  const promise = (async () => {
    const backend = await probeWaveBackend()
    if (backend.backend === 'unavailable')
      throw new WaveModelError(
        backend.reason === 'wasm-blocked' ? 'wasm-blocked' : 'no-backend',
        backend.detail ?? 'No audio backend.',
      )
    const manifest = await loadManifest()
    const entry = manifest.models?.find((item) => item.id === id)
    if (!entry) throw new WaveModelError('model-unavailable', `Wave model ${id} is not present in the package.`)
    const runtime = await loadRuntime()
    const descriptor = waveAdapter(id)
    try {
      const processor = await runtime.AutoProcessor.from_pretrained(descriptor.processorRepository, {
        revision: descriptor.processorRevision,
        local_files_only: true,
      })
      const model = await runtime.AutoModelForAudioClassification.from_pretrained(descriptor.modelRepository, {
        revision: descriptor.modelRevision,
        dtype: descriptor.dtype,
        local_files_only: true,
      })
      assertModelLabels(id, model)
      const loaded = { processor, model }
      loadedModels.set(id, loaded)
      return loaded
    } catch (error) {
      if (error instanceof WaveModelError) throw error
      throw new WaveModelError('load-failed', `${id}: ${errorMessage(error)}`)
    }
  })()
  loadingModels.set(id, promise)
  try {
    return await promise
  } finally {
    loadingModels.delete(id)
  }
}

function validateSamples(samples: Float32Array, maxSeconds: number, id: WaveClassifierAdapterId): void {
  if (!(samples instanceof Float32Array) || samples.length === 0)
    throw new WaveModelError('run-failed', `${id}: expected non-empty mono 16 kHz samples.`)
  const max = Math.max(1, Math.floor(waveAdapter(id).processor.samplingRate * maxSeconds))
  const checked = Math.min(samples.length, max)
  for (let index = 0; index < checked; index++) {
    if (!Number.isFinite(samples[index]))
      throw new WaveModelError('run-failed', `${id}: samples contain a non-finite value.`)
  }
}

async function runAdapter(id: WaveClassifierAdapterId, samples: Float32Array, window = 0): Promise<WaveCompactResult> {
  if (!Number.isInteger(window) || window < 0)
    throw new WaveModelError('run-failed', `${id}: window must be a non-negative integer.`)
  const descriptor = waveAdapter(id)
  validateSamples(samples, descriptor.processor.maxSeconds, id)
  const loaded = await loadAdapterModel(id)
  const max = Math.floor(descriptor.processor.samplingRate * descriptor.processor.maxSeconds)
  const input = samples.length > max ? samples.subarray(0, max) : samples
  try {
    const inputs = await loaded.processor(input, { sampling_rate: descriptor.processor.samplingRate })
    const output = await loaded.model(inputs)
    const logits = output.logits?.data
    if (!logits) throw new WaveModelError('run-failed', `${id}: model returned no logits.`)
    const compact = id === 'ast-audioset' ? compactAstResult(logits, window) : compactMmsResult(logits, window)
    const checked = validateWaveCompactResult(compact, { adapter: id, window })
    if (!checked.ok) throw new WaveModelError('run-failed', `${id}: invalid compact result (${checked.error}).`)
    return checked.value
  } catch (error) {
    if (error instanceof WaveModelError) throw error
    throw new WaveModelError('run-failed', `${id}: ${errorMessage(error)}`)
  }
}

const adapterHandles = new Map<WaveClassifierAdapterId, WaveModelAdapterHandle>()

/** Per-adapter lazy load/run/dispose API backed by the same cached local runtime. */
export function getWaveAdapter(id: WaveClassifierAdapterId): WaveModelAdapterHandle {
  const existing = adapterHandles.get(id)
  if (existing) return existing
  const descriptor = waveAdapter(id)
  const handle: WaveModelAdapterHandle = {
    id,
    descriptor,
    async load() {
      await loadAdapterModel(id)
    },
    run(samples, window = 0) {
      return runAdapter(id, samples, window)
    },
    async dispose() {
      const loaded = loadedModels.get(id)
      loadedModels.delete(id)
      if (!loaded) return
      try {
        await loaded.model.dispose?.()
      } catch {
        // Disposing a model is best-effort; references are dropped either way.
      }
    },
    isLoaded() {
      return loadedModels.has(id)
    },
  }
  adapterHandles.set(id, handle)
  return handle
}

/** Disposes every loaded adapter (used when indexing stops or the page tears the runtime down). */
export async function disposeWaveModels(id?: WaveClassifierAdapterId): Promise<void> {
  const ids = id ? [id] : [...loadedModels.keys()]
  for (const adapterId of ids) await getWaveAdapter(adapterId).dispose()
  if (!id) {
    runtimePromise = null
    packageManifestPromise = null
    activeManifest = null
  }
}

/** Probes CSP/WASM/WebGPU and the same-origin package manifest without loading weights. */
export async function waveModelsStatus(): Promise<WaveModelsStatus> {
  const base = wavePackageBase()
  const backend = await probeWaveBackend()
  if (backend.backend === 'unavailable') {
    return {
      ...backend,
      available: false,
      packageBase: base.href,
      models: [],
      detail: backend.detail,
    }
  }
  try {
    const manifest = activeManifest ?? (await loadManifest())
    return {
      ...backend,
      available: true,
      packageBase: base.href,
      packageVersion: manifest.version,
      models: (manifest.models ?? []).map((entry) => entry.id),
    }
  } catch (error) {
    return {
      ...backend,
      available: false,
      packageBase: base.href,
      models: [],
      detail: errorMessage(error),
    }
  }
}

export interface ClassifyWaveAudioInput {
  /** Mono 16 kHz windows from different parts of the track (up to 10 s each). */
  windows: readonly Float32Array[]
  lyrics?: string | null
}

/**
 * Runs AST on every window, then MMS only on vocal windows when no usable
 * lyric text exists. A failed adapter is reported without erasing the others.
 */
export async function classifyWaveAudio(input: ClassifyWaveAudioInput): Promise<WaveAudioClassification> {
  const backend = await probeWaveBackend()
  const adapterErrors: Partial<Record<WaveClassifierAdapterId, string>> = {}
  const ast: WaveCompactResult[] = []
  const mms: WaveCompactResult[] = []
  if (backend.backend === 'unavailable') {
    const message = backend.detail ?? 'No audio backend.'
    adapterErrors['ast-audioset'] = message
    adapterErrors['mms-lid'] = message
    return {
      ast,
      mms,
      signals: buildWaveClassifierSignals({ ast, mms, lyrics: input.lyrics }),
      backend,
      adapterErrors,
    }
  }
  const astAdapter = getWaveAdapter('ast-audioset')
  for (const [window, samples] of input.windows.entries()) {
    try {
      ast.push(await astAdapter.run(samples, window))
    } catch (error) {
      adapterErrors['ast-audioset'] = errorMessage(error)
    }
  }
  const mmsWindows = selectMmsWindowIndexes(ast, input.lyrics)
  if (mmsWindows.length) {
    const mmsAdapter = getWaveAdapter('mms-lid')
    for (const window of mmsWindows) {
      const samples = input.windows[window]
      if (!samples) continue
      try {
        mms.push(await mmsAdapter.run(samples, window))
      } catch (error) {
        adapterErrors['mms-lid'] = errorMessage(error)
      }
    }
  }
  return {
    ast,
    mms,
    signals: buildWaveClassifierSignals({ ast, mms, lyrics: input.lyrics }),
    backend,
    adapterErrors,
  }
}
