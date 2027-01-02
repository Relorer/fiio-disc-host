/**
 * Local lazy runtime for the Wave classifiers. The same-origin versioned
 * package holds transformers.js 3.5.2, ORT Web assets and the verified model
 * weights; every fetch stays on the page's origin and remote model fallback
 * is forbidden (`allowRemoteModels = false`, `local_files_only: true`). The
 * package is prepared by `scripts/prepare-wave-models.mjs` at publish time as
 * a full Host package (MMS default LID + VoxLingua alternative) or a lite
 * hosted package (VoxLingua LID), and served by Host from its web root (and by
 * the hosted site from its own origin).
 */
import {
  AST_CLASS_LABELS,
  MMS_LANGUAGE_CODES,
  VOXLINGUA_LANGUAGE_CODES,
  WAVE_ADAPTERS,
  WAVE_LID_ADAPTERS,
  WAVE_MODEL_PACKAGE_DIR,
  WAVE_MODEL_PACKAGE_FORMAT,
  WAVE_MODEL_PACKAGE_VERSION,
  buildWaveClassifierSignals,
  compactAstResult,
  compactMmsResult,
  compactVoxlinguaResult,
  isWaveLidAdapter,
  selectLidWindowIndexes,
  validateWaveCompactResult,
  waveAdapter,
  type WaveClassifierAdapterId,
  type WaveClassifierSignals,
  type WaveCompactResult,
  type WaveLidAdapterId,
  type WaveModelDtype,
} from '../domain/waveClassifiers'
import { WAVE_FBANK_MELS, speechbrainFbank } from '../domain/waveFbank'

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

export type WaveModelErrorReason =
  'manifest-not-found' | 'manifest-http-error' | 'manifest-network-error' | 'manifest-invalid-json' | 'manifest-invalid'

export interface WaveModelErrorDetails {
  reason?: WaveModelErrorReason
  httpStatus?: number
  manifestUrl?: string
}

export class WaveModelError extends Error {
  readonly code: WaveModelErrorCode
  readonly reason?: WaveModelErrorReason
  readonly httpStatus?: number
  readonly manifestUrl?: string
  constructor(code: WaveModelErrorCode, message: string, details: WaveModelErrorDetails = {}) {
    super(message)
    this.name = 'WaveModelError'
    this.code = code
    this.reason = details.reason
    this.httpStatus = details.httpStatus
    this.manifestUrl = details.manifestUrl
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
  manifestUrl?: string
  packageVersion?: number
  profile?: string
  defaultLidAdapter?: WaveLidAdapterId | null
  warnings?: string[]
  models: string[]
  detail?: string
  errorCode?: WaveModelErrorCode
  errorReason?: WaveModelErrorReason
  httpStatus?: number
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
  lid: WaveCompactResult[]
  /** Adapter selected from the manifest or the explicit caller option; null when the package has no LID. */
  lidAdapter: WaveLidAdapterId | null
  profile?: string
  signals: WaveClassifierSignals
  backend: WaveBackendProbe
  adapterErrors: Partial<Record<WaveClassifierAdapterId, string>>
}

interface PackageModelEntry {
  id: WaveClassifierAdapterId
  runtime?: string
  repository: string
  revision: string
  processorRepository?: string
  processorRevision?: string
  dtype: WaveModelDtype
  license?: Record<string, unknown>
  files?: { path?: string; sha256?: string; bytes?: number }[]
}

interface PackageManifest {
  format: string
  version: number
  runtime?: { name?: string; version?: string }
  profile?: string
  defaultLidAdapter?: WaveLidAdapterId | null
  warnings?: string[]
  models?: PackageModelEntry[]
}

interface LoadedTransformersModel {
  kind: 'transformers'
  processor: TransformersProcessor
  model: TransformersModel
}

interface OnnxTensor {
  data: Float32Array | number[]
  dims?: number[]
}

interface OnnxTensorCtor {
  new (type: 'float32', data: Float32Array, dims: readonly number[]): OnnxTensor
}

interface OnnxSession {
  inputNames?: readonly string[]
  outputNames?: readonly string[]
  run(feeds: Record<string, OnnxTensor>): Promise<Record<string, OnnxTensor | undefined>>
  release?: () => Promise<void> | void
}

interface OnnxRuntime {
  env: {
    wasm?: {
      wasmPaths?: string | { mjs?: string; wasm?: string }
      proxy?: boolean
      numThreads?: number
    }
  }
  Tensor: OnnxTensorCtor
  InferenceSession: {
    create(model: string, options?: Record<string, unknown>): Promise<OnnxSession>
  }
}

interface LoadedOnnxModel {
  kind: 'onnx'
  session: OnnxSession
  labels: readonly string[]
}

type LoadedModel = LoadedTransformersModel | LoadedOnnxModel

let packageBaseOverride: URL | null = null
let packageManifestPromise: Promise<PackageManifest> | null = null
let runtimePromise: Promise<TransformersRuntime> | null = null
let onnxRuntimePromise: Promise<OnnxRuntime> | null = null
const loadedModels = new Map<WaveClassifierAdapterId, LoadedModel>()
const loadingModels = new Map<WaveClassifierAdapterId, Promise<LoadedModel>>()
let activeManifest: PackageManifest | null = null

/** Overrides the package root only for tests/tools; production uses the app's relative path. */
export function setWavePackageBase(url: URL | string | null): void {
  packageBaseOverride = url === null ? null : new URL(url, document.baseURI)
  packageManifestPromise = null
  runtimePromise = null
  onnxRuntimePromise = null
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
  const manifestUrl = url.href
  let response: Response
  try {
    response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
  } catch (error) {
    throw new WaveModelError(
      'package-missing',
      `Wave model package is unavailable (${manifestUrl}): ${errorMessage(error)}`,
      {
        reason: 'manifest-network-error',
        manifestUrl,
      },
    )
  }
  if (response.status === 404)
    throw new WaveModelError('package-missing', `Wave model package manifest is missing (404): ${manifestUrl}`, {
      reason: 'manifest-not-found',
      httpStatus: 404,
      manifestUrl,
    })
  if (!response.ok)
    throw new WaveModelError(
      'package-missing',
      `Wave model package manifest request failed (${response.status}): ${manifestUrl}`,
      { reason: 'manifest-http-error', httpStatus: response.status, manifestUrl },
    )
  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new WaveModelError('package-invalid', `Wave model package manifest is not JSON: ${manifestUrl}`, {
      reason: 'manifest-invalid-json',
      httpStatus: response.status,
      manifestUrl,
    })
  }
  let manifest: PackageManifest
  try {
    manifest = validateManifest(data)
  } catch (error) {
    if (error instanceof WaveModelError)
      throw new WaveModelError(error.code, error.message, {
        reason: error.reason ?? 'manifest-invalid',
        httpStatus: error.httpStatus ?? response.status,
        manifestUrl: error.manifestUrl ?? manifestUrl,
      })
    throw error
  }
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

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function validatePackageFiles(
  adapter: string,
  descriptor: (typeof WAVE_ADAPTERS)[number],
  raw: unknown,
): PackageModelEntry['files'] {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new WaveModelError('package-invalid', `Package model ${adapter} has no files list.`)
  const files: NonNullable<PackageModelEntry['files']> = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new WaveModelError('package-invalid', `Package model ${adapter} has an invalid file entry.`)
    const file = entry as Record<string, unknown>
    if (
      typeof file.path !== 'string' ||
      !Number.isInteger(file.bytes) ||
      (file.bytes as number) <= 0 ||
      !isSha256(file.sha256)
    )
      throw new WaveModelError('package-invalid', `Package model ${adapter} has an invalid file pin.`)
    files.push({ path: file.path, bytes: file.bytes as number, sha256: file.sha256 })
  }
  const byPath = new Map(files.map((file) => [file.path ?? '', file]))
  const check = (path: string, bytes: number | undefined, sha256: string | undefined, label: string) => {
    const file = byPath.get(path)
    if (!file || !sha256 || (bytes !== undefined && file.bytes !== bytes) || file.sha256 !== sha256)
      throw new WaveModelError('package-invalid', `Package model ${adapter} has a mismatched ${label} pin.`)
  }
  const directory = `weights/${descriptor.modelRepository}`
  check(`${directory}/${descriptor.weightsFile}`, descriptor.weightsBytes, descriptor.weightsSha256, 'weights')
  if (descriptor.runtime === 'transformers') {
    check(`${directory}/config.json`, undefined, descriptor.configSha256, 'config')
    check(`${directory}/preprocessor_config.json`, undefined, descriptor.preprocessorSha256, 'preprocessor')
  } else {
    if (!descriptor.labelsFile)
      throw new WaveModelError('package-invalid', `Package model ${adapter} has no label file pin.`)
    check(`${directory}/${descriptor.labelsFile}`, descriptor.labelsBytes, descriptor.labelsSha256, 'labels')
  }
  return files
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
    if (item.runtime !== descriptor.runtime)
      throw new WaveModelError('package-invalid', `Package model ${adapter} does not match the pinned runtime.`)
    if (item.dtype !== descriptor.dtype)
      throw new WaveModelError('package-invalid', `Package model ${adapter} does not match the pinned dtype.`)
    if (
      descriptor.runtime === 'transformers' &&
      (item.processorRepository !== descriptor.processorRepository ||
        item.processorRevision !== descriptor.processorRevision)
    )
      throw new WaveModelError('package-invalid', `Package model ${adapter} does not match the pinned processor.`)
    const files = validatePackageFiles(adapter, descriptor, item.files)
    models.push({
      id: descriptor.id,
      runtime: descriptor.runtime,
      repository: descriptor.modelRepository,
      revision: descriptor.modelRevision,
      processorRepository: item.processorRepository as string | undefined,
      processorRevision: item.processorRevision as string | undefined,
      dtype: descriptor.dtype,
      license: item.license as Record<string, unknown> | undefined,
      files,
    })
  }
  let defaultLidAdapter: WaveLidAdapterId | null
  if (record.defaultLidAdapter === null) defaultLidAdapter = null
  else if (record.defaultLidAdapter === undefined) {
    defaultLidAdapter = models.some((model) => model.id === 'mms-lid')
      ? 'mms-lid'
      : models.some((model) => model.id === 'voxlingua-lid')
        ? 'voxlingua-lid'
        : null
  } else if (isWaveLidAdapter(record.defaultLidAdapter)) {
    if (!models.some((model) => model.id === record.defaultLidAdapter))
      throw new WaveModelError(
        'package-invalid',
        `Package default LID adapter ${record.defaultLidAdapter} is not in the package.`,
      )
    defaultLidAdapter = record.defaultLidAdapter
  } else {
    throw new WaveModelError(
      'package-invalid',
      `Unknown package default LID adapter: ${JSON.stringify(record.defaultLidAdapter)}`,
    )
  }
  if (record.profile !== undefined && typeof record.profile !== 'string')
    throw new WaveModelError('package-invalid', 'Package profile must be a string.')
  if (record.warnings !== undefined && !Array.isArray(record.warnings))
    throw new WaveModelError('package-invalid', 'Package warnings must be a list.')
  const warnings = Array.isArray(record.warnings)
    ? record.warnings.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    format: WAVE_MODEL_PACKAGE_FORMAT,
    version: WAVE_MODEL_PACKAGE_VERSION,
    runtime: { name: 'transformers', version: TRANSFORMERS_VERSION },
    profile: record.profile,
    defaultLidAdapter,
    warnings,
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

async function loadOnnxRuntime(): Promise<OnnxRuntime> {
  if (onnxRuntimePromise) return onnxRuntimePromise
  onnxRuntimePromise = (async () => {
    const base = wavePackageBase()
    await loadManifest()
    const runtimeUrl = sameOriginUrl(base, 'runtime/ort.min.mjs')
    let imported: unknown
    try {
      imported = await import(/* @vite-ignore */ runtimeUrl.href)
    } catch (error) {
      throw new WaveModelError('runtime-missing', `Cannot load local ONNX runtime: ${errorMessage(error)}`)
    }
    if (typeof imported !== 'object' || imported === null)
      throw new WaveModelError('runtime-missing', 'Local ONNX runtime has no module exports.')
    const candidate = imported as Partial<OnnxRuntime>
    if (typeof candidate.Tensor !== 'function' || typeof candidate.InferenceSession?.create !== 'function')
      throw new WaveModelError('runtime-missing', 'Local ONNX runtime has no expected exports.')
    const mod = candidate as OnnxRuntime
    if (mod.env.wasm) {
      mod.env.wasm.wasmPaths = {
        mjs: sameOriginUrl(base, 'runtime/ort-wasm-simd-threaded.jsep.mjs').href,
        wasm: sameOriginUrl(base, 'runtime/ort-wasm-simd-threaded.jsep.wasm').href,
      }
      mod.env.wasm.proxy = false
      mod.env.wasm.numThreads = 1
    }
    return mod
  })()
  try {
    return await onnxRuntimePromise
  } catch (error) {
    onnxRuntimePromise = null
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
  } else if (id === 'mms-lid') {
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
  } else {
    throw new WaveModelError('load-failed', `${id}: not a transformers model.`)
  }
}

function validateOnnxLabels(id: WaveClassifierAdapterId, value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length !== VOXLINGUA_LANGUAGE_CODES.length)
    throw new WaveModelError(
      'load-failed',
      `${id}: expected ${VOXLINGUA_LANGUAGE_CODES.length} labels, got ${Array.isArray(value) ? value.length : 'none'}.`,
    )
  const labels: string[] = []
  for (const [index, entry] of value.entries()) {
    const record = entry as { language?: unknown; label?: unknown } | null
    const expected = VOXLINGUA_LANGUAGE_CODES[index]
    const language = typeof record === 'object' && record !== null ? record.language : undefined
    const label = typeof record === 'object' && record !== null ? record.label : undefined
    if (
      typeof language !== 'string' ||
      language !== expected ||
      typeof label !== 'string' ||
      !label.startsWith(`${expected}:`)
    )
      throw new WaveModelError('load-failed', `${id}: label ${index} does not match the pinned list.`)
    labels.push(language)
  }
  return labels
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
    if (!entry)
      throw new WaveModelError(
        'model-unavailable',
        `Wave model ${id} is not present in the package (profile ${manifest.profile ?? 'custom'}).`,
      )
    const descriptor = waveAdapter(id)
    try {
      if (descriptor.runtime === 'onnx') {
        const labelsPath = `weights/${descriptor.modelRepository}/${descriptor.labelsFile ?? ''}`
        const weightsPath = `weights/${descriptor.modelRepository}/${descriptor.weightsFile}`
        const labelFile = entry.files?.find((file) => file.path === labelsPath)
        const weightsFile = entry.files?.find((file) => file.path === weightsPath)
        if (!labelFile || !weightsFile) throw new WaveModelError('load-failed', `${id}: package files are incomplete.`)
        const base = wavePackageBase()
        const runtime = await loadOnnxRuntime()
        const labelsResponse = await fetch(sameOriginUrl(base, labelsPath), {
          credentials: 'same-origin',
          cache: 'no-store',
        })
        if (!labelsResponse.ok)
          throw new WaveModelError('load-failed', `${id}: labels.json is missing (${labelsResponse.status}).`)
        const labels = validateOnnxLabels(id, await labelsResponse.json())
        const modelUrl = sameOriginUrl(base, weightsPath)
        const session = await runtime.InferenceSession.create(modelUrl.href, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        })
        if (session.inputNames && !session.inputNames.includes('features'))
          throw new WaveModelError('load-failed', `${id}: ONNX model has no features input.`)
        if (session.inputNames && !session.inputNames.includes('wav_lens'))
          throw new WaveModelError('load-failed', `${id}: ONNX model has no wav_lens input.`)
        if (session.outputNames && !session.outputNames.includes('probabilities'))
          throw new WaveModelError('load-failed', `${id}: ONNX model has no probabilities output.`)
        const loaded: LoadedOnnxModel = { kind: 'onnx', session, labels }
        loadedModels.set(id, loaded)
        return loaded
      }
      const runtime = await loadRuntime()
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
      const loaded: LoadedTransformersModel = { kind: 'transformers', processor, model }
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
    let compact: WaveCompactResult
    if (loaded.kind === 'onnx') {
      const features = speechbrainFbank(input)
      if (features.frames === 0) throw new WaveModelError('run-failed', `${id}: empty audio window.`)
      const runtime = await loadOnnxRuntime()
      const featuresTensor = new runtime.Tensor('float32', features.data, [1, features.frames, WAVE_FBANK_MELS])
      const lensTensor = new runtime.Tensor('float32', Float32Array.from([1]), [1])
      const output = await loaded.session.run({ features: featuresTensor, wav_lens: lensTensor })
      const probabilities = output.probabilities?.data
      if (!probabilities) throw new WaveModelError('run-failed', `${id}: model returned no probabilities.`)
      compact = compactVoxlinguaResult(probabilities, window)
    } else {
      const inputs = await loaded.processor(input, { sampling_rate: descriptor.processor.samplingRate })
      const output = await loaded.model(inputs)
      const logits = output.logits?.data
      if (!logits) throw new WaveModelError('run-failed', `${id}: model returned no logits.`)
      compact = id === 'ast-audioset' ? compactAstResult(logits, window) : compactMmsResult(logits, window)
    }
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
        if (loaded.kind === 'onnx') await loaded.session.release?.()
        else await loaded.model.dispose?.()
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
    onnxRuntimePromise = null
    packageManifestPromise = null
    activeManifest = null
  }
}

/** Probes CSP/WASM/WebGPU and the same-origin package manifest without loading weights. */
export async function waveModelsStatus(): Promise<WaveModelsStatus> {
  const base = wavePackageBase()
  const manifestUrl = new URL('manifest.json', base).href
  const backend = await probeWaveBackend()
  if (backend.backend === 'unavailable') {
    return {
      ...backend,
      available: false,
      packageBase: base.href,
      manifestUrl,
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
      manifestUrl,
      packageVersion: manifest.version,
      profile: manifest.profile,
      defaultLidAdapter: manifest.defaultLidAdapter ?? null,
      warnings: manifest.warnings,
      models: (manifest.models ?? []).map((entry) => entry.id),
    }
  } catch (error) {
    const waveError = error instanceof WaveModelError ? error : null
    return {
      ...backend,
      available: false,
      packageBase: base.href,
      manifestUrl: waveError?.manifestUrl ?? manifestUrl,
      models: [],
      detail: errorMessage(error),
      ...(waveError?.code ? { errorCode: waveError.code } : {}),
      ...(waveError?.reason ? { errorReason: waveError.reason } : {}),
      ...(waveError?.httpStatus !== undefined ? { httpStatus: waveError.httpStatus } : {}),
    }
  }
}

export interface ClassifyWaveAudioInput {
  /** Mono 16 kHz windows from different parts of the track (up to 10 s each). */
  windows: readonly Float32Array[]
  lyrics?: string | null
  /** Explicit LID adapter override; missing package model is reported, never silently substituted. */
  lidAdapter?: WaveLidAdapterId
}

/**
 * Runs AST on every window, then the selected LID adapter (the manifest's
 * default, or an explicit `lidAdapter`) only on vocal windows when no usable
 * lyric text exists. A failed adapter is reported without erasing the others;
 * a selected adapter absent from the package is an explicit error, not a
 * silent fallback.
 */
export async function classifyWaveAudio(input: ClassifyWaveAudioInput): Promise<WaveAudioClassification> {
  if (input.lidAdapter !== undefined && !isWaveLidAdapter(input.lidAdapter))
    throw new Error(`Unknown wave LID adapter: ${String(input.lidAdapter)}`)
  const backend = await probeWaveBackend()
  const adapterErrors: Partial<Record<WaveClassifierAdapterId, string>> = {}
  const ast: WaveCompactResult[] = []
  const lid: WaveCompactResult[] = []
  if (backend.backend === 'unavailable') {
    const message = backend.detail ?? 'No audio backend.'
    const lidAdapter = input.lidAdapter ?? null
    adapterErrors['ast-audioset'] = message
    if (lidAdapter) adapterErrors[lidAdapter] = message
    else for (const id of WAVE_LID_ADAPTERS) adapterErrors[id] = message
    return {
      ast,
      lid,
      lidAdapter,
      signals: buildWaveClassifierSignals({ ast, lid, lyrics: input.lyrics }),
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
  let manifest = activeManifest
  if (!manifest) {
    try {
      manifest = await loadManifest()
    } catch (error) {
      adapterErrors['ast-audioset'] ??= errorMessage(error)
    }
  }
  const lidAdapter = input.lidAdapter ?? manifest?.defaultLidAdapter ?? null
  const lidWindows = selectLidWindowIndexes(ast, input.lyrics)
  if (lidWindows.length && lidAdapter) {
    const entry = manifest?.models?.find((item) => item.id === lidAdapter)
    if (!entry) {
      adapterErrors[lidAdapter] =
        `Wave model ${lidAdapter} is not present in the package (profile ${manifest?.profile ?? 'custom'}); no fallback adapter is used.`
    } else {
      const lidAdapterHandle = getWaveAdapter(lidAdapter)
      for (const window of lidWindows) {
        const samples = input.windows[window]
        if (!samples) continue
        try {
          lid.push(await lidAdapterHandle.run(samples, window))
        } catch (error) {
          adapterErrors[lidAdapter] = errorMessage(error)
        }
      }
    }
  }
  return {
    ast,
    lid,
    lidAdapter,
    profile: manifest?.profile,
    signals: buildWaveClassifierSignals({ ast, lid, lyrics: input.lyrics }),
    backend,
    adapterErrors,
  }
}
