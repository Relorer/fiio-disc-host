#!/usr/bin/env node
// Prepares the same-origin Wave classifier package for publishing: copies the
// local transformers.js 3.5.2 browser runtime, ORT Web WASM assets and the
// local ORT module from node_modules, downloads pinned AST/MMS/VoxLingua files
// into a versioned directory and verifies every byte and license. Weights
// never go into git, and npm run check / normal CI do not call this script.
// The full profile (Host default) ships AST + MMS-LID-126 (CC-BY-NC-4.0,
// non-commercial warning in NOTICE) + VoxLingua107; the lite profile (hosted
// Pages) ships AST + VoxLingua107 and enforces the 100 MB hosted file limit.
import { createHash } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const WEBAPP = resolve(HERE, '..')
export const DEFAULT_MANIFEST = join(HERE, 'wave-models.manifest.json')
/** Host release package file limit (the 974 MB MMS q8 fits). */
export const MAX_PACKAGE_FILE_BYTES = 1024 * 1024 * 1024
/** GitHub Pages refuses files over 100 MB; the lite hosted profile enforces it. */
export const MAX_HOSTED_FILE_BYTES = 100 * 1024 * 1024
/** GitHub Pages published sites are capped at 1 GiB. */
export const MAX_HOSTED_TOTAL_BYTES = 1024 * 1024 * 1024
const LID_MODEL_IDS = new Set(['mms-lid', 'voxlingua-lid'])

const normalizeLicense = (id) => String(id).trim().toLowerCase()
const sha256Hex = (data) => createHash('sha256').update(data).digest('hex')

function fail(message) {
  throw new Error(message)
}

function checkRelativePath(value, label) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('/') ||
    value.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')
  )
    fail(`${label}: unsafe path ${JSON.stringify(value)}`)
  return value.split(sep).join('/')
}

/** Reads and validates the checked-in manifest; every URL must be HTTPS. */
export function loadManifest(file = DEFAULT_MANIFEST) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  if (manifest.format !== 'wave-model-package' || manifest.version !== 1)
    fail('wave-models manifest: expected format wave-model-package version 1')
  if (!Array.isArray(manifest.allowedLicenses) || !manifest.allowedLicenses.length)
    fail('wave-models manifest: allowedLicenses is required')
  if (!manifest.runtime || manifest.runtime.name !== 'transformers' || manifest.runtime.version !== '3.5.2')
    fail('wave-models manifest: runtime must be transformers 3.5.2')
  if (
    !manifest.runtime.onnx ||
    manifest.runtime.onnx.package !== 'onnxruntime-web' ||
    !manifest.runtime.onnx.version ||
    manifest.runtime.onnx.license !== 'MIT'
  )
    fail('wave-models manifest: runtime must pin onnxruntime-web (MIT)')
  for (const list of [
    manifest.runtime.files,
    manifest.runtime.licenses,
    ...manifest.models.map((model) => model.files),
  ]) {
    if (!Array.isArray(list) || !list.length) fail('wave-models manifest: empty file list')
    for (const file of list) {
      checkRelativePath(file.path, 'package file')
      if (!file.source && !file.url) fail(`wave-models manifest: ${file.path} has no source or url`)
      if (!Number.isInteger(file.bytes) || file.bytes <= 0 || !/^[0-9a-f]{64}$/.test(file.sha256))
        fail(`wave-models manifest: ${file.path} needs bytes and sha256`)
      if (file.url && !file.url.startsWith('https://')) fail(`wave-models manifest: ${file.path} url must be https`)
    }
  }
  if (!Array.isArray(manifest.models) || !manifest.models.length) fail('wave-models manifest: models is required')
  const ids = new Set()
  for (const model of manifest.models) {
    if (!model.id || ids.has(model.id)) fail(`wave-models manifest: duplicate or empty model id ${String(model.id)}`)
    ids.add(model.id)
    if (model.runtime !== 'transformers' && model.runtime !== 'onnx')
      fail(`wave-models manifest: model ${model.id} needs runtime transformers or onnx`)
    if (!model.repository || !model.revision || !model.dtype || !model.license?.id)
      fail(`wave-models manifest: incomplete model ${model.id}`)
    if (model.runtime === 'transformers' && (!model.processorRepository || !model.processorRevision))
      fail(`wave-models manifest: model ${model.id} needs processor repository and revision`)
    if (model.runtime === 'onnx' && !model.files.some((file) => file.path.endsWith('/labels.json')))
      fail(`wave-models manifest: onnx model ${model.id} needs labels.json`)
  }
  if (!manifest.profiles || typeof manifest.profiles !== 'object') fail('wave-models manifest: profiles is required')
  for (const [name, profile] of Object.entries(manifest.profiles)) {
    if (!Array.isArray(profile.models) || !profile.models.length)
      fail(`wave-models manifest: profile ${name} has no models`)
    for (const id of profile.models) {
      if (!ids.has(id)) fail(`wave-models manifest: profile ${name} references unknown model ${id}`)
    }
    if (profile.defaultLidAdapter !== null && !LID_MODEL_IDS.has(profile.defaultLidAdapter))
      fail(`wave-models manifest: profile ${name} has an unknown default LID adapter`)
    if (profile.defaultLidAdapter !== null && !profile.models.includes(profile.defaultLidAdapter))
      fail(`wave-models manifest: profile ${name} default LID adapter is not in its models`)
  }
  return manifest
}

export function checkModelLicense(model, allowedLicenses, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? MAX_PACKAGE_FILE_BYTES
  const issues = []
  if (!model.license?.id || !model.license?.baseLicense) issues.push('license metadata is incomplete')
  else {
    const allowed = new Set(allowedLicenses.map(normalizeLicense))
    if (!allowed.has(normalizeLicense(model.license.id))) {
      issues.push(
        `license ${model.license.id} is not in the allowed list (${allowedLicenses.join(', ')}); report before publishing`,
      )
    }
    if (normalizeLicense(model.license.id) !== normalizeLicense(model.license.baseLicense)) {
      issues.push(`recorded license ${model.license.id} differs from base model license ${model.license.baseLicense}`)
    }
    if (normalizeLicense(model.license.id) === 'cc-by-nc-4.0' && model.license.nonCommercial !== true) {
      issues.push('CC-BY-NC-4.0 model must be marked nonCommercial: true with an explicit notice')
    }
  }
  for (const file of model.files ?? []) {
    if (file.bytes > maxFileBytes) {
      issues.push(`${file.path} is ${file.bytes} bytes, over the ${maxFileBytes}-byte same-origin package file limit`)
    }
  }
  return issues.length ? `${model.id}: ${issues.join('; ')}` : null
}

/** Resolves a package profile (or explicit model list) without touching the network. */
export function selectPackage(manifest, options = {}) {
  const hasModels = Array.isArray(options.models) && options.models.length > 0
  const profileName = options.profile ?? (hasModels ? 'custom' : 'full')
  const profile = manifest.profiles?.[profileName]
  if (!profile && !(hasModels && !options.profile)) fail(`unknown wave model profile: ${profileName}`)
  const selectedIds = hasModels
    ? [...new Set(options.models.map((id) => String(id).trim()).filter(Boolean))]
    : [...profile.models]
  if (!selectedIds.length) fail('wave model selection is empty')
  const selected = selectedIds.map(
    (id) => manifest.models.find((model) => model.id === id) ?? fail(`unknown model id: ${id}`),
  )
  let defaultLidAdapter
  if (options.lidAdapter !== undefined) {
    if (!LID_MODEL_IDS.has(options.lidAdapter)) fail(`unknown LID adapter: ${options.lidAdapter}`)
    if (!selectedIds.includes(options.lidAdapter))
      fail(`LID adapter ${options.lidAdapter} is not among the selected models`)
    defaultLidAdapter = options.lidAdapter
  } else if (hasModels) {
    defaultLidAdapter = selectedIds.includes('mms-lid')
      ? 'mms-lid'
      : selectedIds.includes('voxlingua-lid')
        ? 'voxlingua-lid'
        : null
  } else {
    defaultLidAdapter = profile.defaultLidAdapter ?? null
  }
  if (defaultLidAdapter !== null && !selectedIds.includes(defaultLidAdapter))
    fail(`default LID adapter ${defaultLidAdapter} is not among the selected models`)
  const maxFileBytes = profileName === 'lite' ? MAX_HOSTED_FILE_BYTES : MAX_PACKAGE_FILE_BYTES
  const maxTotalBytes = profileName === 'lite' ? MAX_HOSTED_TOTAL_BYTES : null
  return { profile: profileName, selected, defaultLidAdapter, maxFileBytes, maxTotalBytes }
}

async function fetchJson(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) })
  if (!response.ok) fail(`HTTP ${response.status} for ${url}`)
  return response.json()
}

/** Checks the pinned Hugging Face revisions and the base model's recorded license. */
export async function checkModelMetadata(model) {
  const repo = await fetchJson(`https://huggingface.co/api/models/${model.repository}`)
  if (repo.sha !== model.revision) fail(`${model.id}: Hugging Face revision is ${repo.sha}, expected ${model.revision}`)
  const baseTag = `base_model:${model.license.baseModel}`
  const declaresBase = repo.cardData?.base_model === model.license.baseModel || (repo.tags ?? []).includes(baseTag)
  if (!declaresBase) fail(`${model.id}: conversion does not declare base model ${model.license.baseModel}`)
  if (repo.cardData?.license && normalizeLicense(repo.cardData.license) !== normalizeLicense(model.license.id))
    fail(`${model.id}: Hugging Face license ${repo.cardData.license} differs from manifest ${model.license.id}`)
  const base = await fetchJson(`https://huggingface.co/api/models/${model.license.baseModel}`)
  if (base.sha !== model.license.baseRevision)
    fail(`${model.id}: base model revision is ${base.sha}, expected ${model.license.baseRevision}`)
  const baseLicense = base.cardData?.license
  if (!baseLicense || normalizeLicense(baseLicense) !== normalizeLicense(model.license.baseLicense))
    fail(`${model.id}: base model license is ${String(baseLicense)}, expected ${model.license.baseLicense}`)
  if (normalizeLicense(baseLicense) !== normalizeLicense(model.license.id))
    fail(`${model.id}: base model license ${baseLicense} differs from its package license ${model.license.id}`)
}

async function verifyFile(path, expectedBytes, expectedSha256, label) {
  const info = statSync(path)
  if (info.size !== expectedBytes) fail(`${label}: expected ${expectedBytes} bytes, got ${info.size}`)
  const data = readFileSync(path)
  const digest = sha256Hex(data)
  if (digest !== expectedSha256) fail(`${label}: sha256 ${digest} does not match ${expectedSha256}`)
}

function verifyRuntimeInstall(manifest) {
  const pkg = JSON.parse(readFileSync(join(WEBAPP, 'node_modules/@huggingface/transformers/package.json'), 'utf8'))
  if (pkg.version !== manifest.runtime.version)
    fail(`transformers.js installed version is ${pkg.version}, expected ${manifest.runtime.version}`)
  if (pkg.license !== manifest.runtime.license)
    fail(`transformers.js license is ${pkg.license}, expected ${manifest.runtime.license}`)
  const onnx = JSON.parse(readFileSync(join(WEBAPP, 'node_modules/onnxruntime-web/package.json'), 'utf8'))
  if (onnx.version !== manifest.runtime.onnx.version)
    fail(`onnxruntime-web installed version is ${onnx.version}, expected ${manifest.runtime.onnx.version}`)
  if (onnx.license !== manifest.runtime.onnx.license)
    fail(`onnxruntime-web license is ${onnx.license}, expected ${manifest.runtime.onnx.license}`)
}

async function downloadFile(url, target, bytes, sha256, label) {
  mkdirSync(dirname(target), { recursive: true })
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60_000) })
  if (!response.ok || !response.body) fail(`${label}: HTTP ${response.status}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target))
  await verifyFile(target, bytes, sha256, label)
}

export function parseArgs(argv) {
  const args = {
    out: resolve(process.cwd(), 'work/wave-models/wave-classifiers/v1'),
    models: null,
    profile: undefined,
    lidAdapter: undefined,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--out') args.out = resolve(process.cwd(), argv[++index] ?? fail('--out needs a path'))
    else if (arg === '--profile') args.profile = argv[++index] ?? fail('--profile needs full or lite')
    else if (arg === '--lid-adapter') args.lidAdapter = argv[++index] ?? fail('--lid-adapter needs a model id')
    else if (arg === '--models')
      args.models = (argv[++index] ?? fail('--models needs a comma list'))
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    else fail(`unknown argument: ${arg}`)
  }
  return args
}

function licenseWarnings(model) {
  const warnings = []
  if (normalizeLicense(model.license.id) === 'cc-by-nc-4.0' || model.license.nonCommercial === true) {
    warnings.push(
      `${model.id}: ${model.license.id} (${model.license.name ?? model.license.id}) — NON-COMMERCIAL USE ONLY. Source: ${model.license.sourceUrl}`,
    )
  }
  return warnings
}

export async function prepareWaveModels(options = {}) {
  const manifest = loadManifest(options.manifest ?? DEFAULT_MANIFEST)
  const selection = selectPackage(manifest, options)
  const { profile, selected, defaultLidAdapter, maxFileBytes, maxTotalBytes } = selection
  const licenseErrors = selected
    .map((model) => checkModelLicense(model, manifest.allowedLicenses, { maxFileBytes }))
    .filter(Boolean)
  if (licenseErrors.length) fail(licenseErrors.join('\n'))
  const totalBytes = [...manifest.runtime.files, ...selected.flatMap((model) => model.files)].reduce(
    (sum, file) => sum + file.bytes,
    0,
  )
  if (maxTotalBytes !== null && totalBytes > maxTotalBytes)
    fail(`package profile ${profile} is ${totalBytes} bytes, over the ${maxTotalBytes}-byte hosted limit`)

  verifyRuntimeInstall(manifest)
  for (const file of [...manifest.runtime.files, ...manifest.runtime.licenses]) {
    const source = resolve(WEBAPP, file.source ?? fail(`${file.path} has no local source`))
    if (!existsSync(source)) fail(`missing local runtime file ${relative(WEBAPP, source)}`)
    await verifyFile(source, file.bytes, file.sha256, file.path)
  }
  for (const model of selected) await checkModelMetadata(model)

  const out = resolve(options.out ?? resolve(process.cwd(), 'work/wave-models/wave-classifiers/v1'))
  if (out === resolve('/') || out === WEBAPP) fail(`refusing to write the model package to ${out}`)
  const staging = `${out}.tmp-${process.pid}-${Date.now()}`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  try {
    for (const file of manifest.runtime.files) {
      const source = resolve(WEBAPP, file.source)
      const target = join(staging, file.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, readFileSync(source))
      await verifyFile(target, file.bytes, file.sha256, file.path)
    }
    for (const file of manifest.runtime.licenses) {
      const source = resolve(WEBAPP, file.source)
      const target = join(staging, file.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, readFileSync(source))
      await verifyFile(target, file.bytes, file.sha256, file.path)
    }
    const warnings = selected.flatMap(licenseWarnings)
    const packageManifest = {
      format: manifest.format,
      version: manifest.version,
      profile,
      defaultLidAdapter,
      warnings,
      runtime: {
        name: manifest.runtime.name,
        version: manifest.runtime.version,
        license: manifest.runtime.license,
        onnx: manifest.runtime.onnx,
        files: manifest.runtime.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
        licenses: manifest.runtime.licenses.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
      },
      models: [],
    }
    for (const model of selected) {
      const files = []
      for (const file of model.files) {
        const target = join(staging, file.path)
        await downloadFile(file.url, target, file.bytes, file.sha256, `${model.id}: ${file.path}`)
        files.push({ path: file.path, bytes: file.bytes, sha256: file.sha256 })
      }
      packageManifest.models.push({
        id: model.id,
        runtime: model.runtime,
        repository: model.repository,
        revision: model.revision,
        ...(model.runtime === 'transformers'
          ? {
              processorRepository: model.processorRepository,
              processorRevision: model.processorRevision,
            }
          : {}),
        dtype: model.dtype,
        license: {
          id: model.license.id,
          name: model.license.name,
          baseModel: model.license.baseModel,
          baseRevision: model.license.baseRevision,
          baseLicense: model.license.baseLicense,
          sourceUrl: model.license.sourceUrl,
          ...(model.license.nonCommercial ? { nonCommercial: true } : {}),
          ...(model.license.notice ? { notice: model.license.notice } : {}),
        },
        files,
      })
    }
    writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(packageManifest, null, 2)}\n`)
    const noticeLines = [
      'Wave classifier model package',
      `Profile: ${profile}; default LID adapter: ${defaultLidAdapter ?? 'none'}`,
      `transformers.js ${manifest.runtime.version} — ${manifest.runtime.license}`,
      `onnxruntime-web ${manifest.runtime.onnx.version} — ${manifest.runtime.onnx.license}`,
      ...packageManifest.models.map(
        (model) =>
          `${model.id}: ${model.repository}@${model.revision} — ${model.license.id} (${model.license.sourceUrl})`,
      ),
      '',
      ...(warnings.length ? ['LICENSE WARNINGS:', ...warnings.map((line) => `- ${line}`), ''] : []),
    ]
    writeFileSync(join(staging, 'licenses/NOTICE.txt'), noticeLines.join('\n'))
    rmSync(out, { recursive: true, force: true })
    mkdirSync(dirname(out), { recursive: true })
    renameSync(staging, out)
    return { out, manifest: packageManifest }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      'Usage: node scripts/prepare-wave-models.mjs [--out <dir>] [--profile full|lite] [--models id,id] [--lid-adapter id]',
    )
    process.exit(0)
  }
  prepareWaveModels(args)
    .then(({ out, manifest }) => {
      const files = manifest.models.flatMap((model) => model.files)
      const bytes = files.reduce((sum, file) => sum + file.bytes, 0)
      const runtimeBytes = manifest.runtime.files.reduce((sum, file) => sum + file.bytes, 0)
      console.log(`Wave model package: ${out}`)
      console.log(`Profile: ${manifest.profile}; default LID adapter: ${manifest.defaultLidAdapter ?? 'none'}`)
      console.log(`Models: ${manifest.models.map((model) => model.id).join(', ')}`)
      console.log(
        `Files: ${files.length} weights/metadata files, ${bytes} bytes (${(bytes / 1048576).toFixed(1)} MiB) + runtime ${runtimeBytes} bytes`,
      )
      for (const model of manifest.models) {
        console.log(
          `  ${model.id}: ${model.repository}@${model.revision.slice(0, 12)} ${model.dtype} — ${model.license.id}`,
        )
      }
      for (const warning of manifest.warnings ?? []) console.log(`  WARNING: ${warning}`)
    })
    .catch((error) => {
      console.error(`wave models: ${error.message}`)
      process.exit(1)
    })
}
