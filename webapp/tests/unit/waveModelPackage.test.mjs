// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_HOSTED_FILE_BYTES,
  MAX_PACKAGE_FILE_BYTES,
  checkModelLicense,
  loadManifest,
  parseArgs,
  selectPackage,
} from '../../scripts/prepare-wave-models.mjs'
import { disposeWaveModels, setWavePackageBase, waveModelsStatus } from '../../src/lib/waveModels'

describe('wave model package manifest', () => {
  const manifest = loadManifest()

  it('allows AST, VoxLingua and explicitly marked non-commercial MMS', () => {
    const ast = manifest.models.find((model) => model.id === 'ast-audioset')
    const mms = manifest.models.find((model) => model.id === 'mms-lid')
    const vox = manifest.models.find((model) => model.id === 'voxlingua-lid')
    expect(checkModelLicense(ast, manifest.allowedLicenses)).toBeNull()
    expect(checkModelLicense(vox, manifest.allowedLicenses)).toBeNull()
    expect(checkModelLicense(mms, manifest.allowedLicenses)).toBeNull()
    expect(manifest.allowedLicenses).toContain('CC-BY-NC-4.0')
    expect(mms.license.nonCommercial).toBe(true)
    expect(mms.license.notice).toContain('non-commercial')
    expect(
      checkModelLicense({ ...mms, license: { ...mms.license, nonCommercial: false } }, manifest.allowedLicenses),
    ).toContain('nonCommercial')
    expect(checkModelLicense({ ...ast, license: undefined }, manifest.allowedLicenses)).toContain('incomplete')
    expect(checkModelLicense({ ...ast, license: { ...ast.license, id: 'MIT' } }, manifest.allowedLicenses)).toContain(
      'differs from base model license',
    )
    expect(
      checkModelLicense(
        { ...ast, files: [{ ...ast.files[0], bytes: MAX_PACKAGE_FILE_BYTES + 1 }] },
        manifest.allowedLicenses,
      ),
    ).toContain('over the')
  })

  it('enforces the hosted 100 MB per-file limit on the lite profile only', () => {
    const mms = manifest.models.find((model) => model.id === 'mms-lid')
    const hostedError = checkModelLicense(mms, manifest.allowedLicenses, {
      maxFileBytes: MAX_HOSTED_FILE_BYTES,
    })
    expect(hostedError).toContain('over the')
    expect(hostedError).toContain(String(MAX_HOSTED_FILE_BYTES))
    const lite = selectPackage(manifest, { profile: 'lite' })
    expect(lite.selected.map((model) => model.id)).toEqual(['ast-audioset', 'voxlingua-lid'])
    expect(lite.defaultLidAdapter).toBe('voxlingua-lid')
    expect(lite.maxFileBytes).toBe(MAX_HOSTED_FILE_BYTES)
    for (const model of lite.selected) {
      for (const file of model.files) expect(file.bytes).toBeLessThanOrEqual(MAX_HOSTED_FILE_BYTES)
      expect(checkModelLicense(model, manifest.allowedLicenses, { maxFileBytes: lite.maxFileBytes })).toBeNull()
    }
  })

  it('ships full as the default profile with MMS as default LID and VoxLingua alternative', () => {
    const full = selectPackage(manifest, {})
    expect(full.profile).toBe('full')
    expect(full.selected.map((model) => model.id)).toEqual(['ast-audioset', 'mms-lid', 'voxlingua-lid'])
    expect(full.defaultLidAdapter).toBe('mms-lid')
    expect(full.maxFileBytes).toBe(MAX_PACKAGE_FILE_BYTES)
    const explicitVox = selectPackage(manifest, { profile: 'full', lidAdapter: 'voxlingua-lid' })
    expect(explicitVox.defaultLidAdapter).toBe('voxlingua-lid')
    expect(selectPackage(manifest, { models: ['ast-audioset'] }).defaultLidAdapter).toBeNull()
    expect(selectPackage(manifest, { models: ['ast-audioset', 'voxlingua-lid'] }).defaultLidAdapter).toBe(
      'voxlingua-lid',
    )
    expect(() => selectPackage(manifest, { profile: 'lite', lidAdapter: 'mms-lid' })).toThrow(/not among/)
    expect(() => selectPackage(manifest, { profile: 'nope' })).toThrow(/unknown wave model profile/)
  })

  it('matches pinned descriptors and file hashes for AST, MMS and VoxLingua', () => {
    const ast = manifest.models.find((model) => model.id === 'ast-audioset')
    const mms = manifest.models.find((model) => model.id === 'mms-lid')
    const vox = manifest.models.find((model) => model.id === 'voxlingua-lid')
    expect(ast.runtime).toBe('transformers')
    expect(ast.repository).toBe('Xenova/ast-finetuned-audioset-10-10-0.4593')
    expect(ast.revision).toBe('249a1fbf0286b40e7f1ed687a8ae396997bf7dc6')
    expect(ast.dtype).toBe('q8')
    expect(ast.files.find((file) => file.path.endsWith('model_quantized.onnx'))).toMatchObject({
      bytes: 90807386,
      sha256: '807d244b58a30eaa89f0a721fb841619c696857aabe4eac93769bd0b61497f61',
    })
    expect(mms.runtime).toBe('transformers')
    expect(mms.repository).toBe('Xenova/mms-lid-126')
    expect(mms.revision).toBe('0a867d6b271b76c068b2ce43f7ecebb76c58205d')
    expect(mms.files.find((file) => file.path.endsWith('model_quantized.onnx'))).toMatchObject({
      bytes: 973919443,
      sha256: '91518d5d1d91b224e21a16b55692d1cec28b18d2c0956f3031ff2dc1be42a03c',
    })
    expect(vox.runtime).toBe('onnx')
    expect(vox.repository).toBe('beginning-ai/speechbrain-lang-id-voxlingua107-ecapa-onnx')
    expect(vox.revision).toBe('746b6a8f7ec7687f637470086a401e77414bf02e')
    expect(vox.dtype).toBe('fp32')
    expect(vox.license.id).toBe('Apache-2.0')
    expect(vox.files.find((file) => file.path.endsWith('model.onnx'))).toMatchObject({
      bytes: 85408466,
      sha256: 'f7d7a3856eec4087dc39fbf5df06ce75a978b45db6121f8afb6fad4796d1d2ed',
    })
    expect(vox.files.find((file) => file.path.endsWith('labels.json'))).toMatchObject({
      bytes: 6241,
      sha256: 'eb1be935da64b34ad70d57077b5458019593fad0ba195fb8ec8e838f2e765f41',
    })
    expect(manifest.runtime.files.find((file) => file.path === 'runtime/ort.min.mjs')).toMatchObject({
      bytes: 355057,
      sha256: '70869c209b39097fe577ac4c1ae60cbfdf1574747b2d644423c16ffd9af7f2b5',
    })
    expect(manifest.runtime.licenses.find((file) => file.path === 'licenses/OnnxRuntime-MIT.txt')).toBeTruthy()
  })

  it('parses profile, model list and LID adapter arguments', () => {
    expect(parseArgs(['--profile', 'lite', '--out', 'out'])).toMatchObject({ profile: 'lite', models: null })
    expect(parseArgs(['--models', 'ast-audioset,mms-lid', '--lid-adapter', 'mms-lid'])).toMatchObject({
      models: ['ast-audioset', 'mms-lid'],
      lidAdapter: 'mms-lid',
    })
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown argument/)
  })
})

describe('wave model runtime manifest diagnostics', () => {
  const validManifest = JSON.stringify({
    format: 'wave-model-package',
    version: 1,
    runtime: { name: 'transformers', version: '3.5.2' },
    models: [],
  })

  beforeEach(async () => {
    await disposeWaveModels()
    setWavePackageBase('/models/wave-classifiers/v1/')
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await disposeWaveModels()
    setWavePackageBase(null)
  })

  it('distinguishes 404, then recovers after the package appears without reloading the page', async () => {
    const requests = []
    let present = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input) => {
        requests.push(String(input))
        if (!present) return new Response(null, { status: 404 })
        return new Response(validManifest, { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    )
    const manifestUrl = new URL('/models/wave-classifiers/v1/manifest.json', location.href).href

    const missing = await waveModelsStatus()
    expect(missing.available).toBe(false)
    expect(missing.errorCode).toBe('package-missing')
    expect(missing.errorReason).toBe('manifest-not-found')
    expect(missing.httpStatus).toBe(404)
    expect(missing.manifestUrl).toBe(manifestUrl)
    expect(missing.detail).toContain('404')
    expect(missing.detail).toContain(manifestUrl)
    // Only the manifest was requested: no runtime or weight fetch before success.
    expect(requests).toEqual([manifestUrl])

    present = true
    const ready = await waveModelsStatus()
    expect(ready.available).toBe(true)
    expect(ready.errorCode).toBeUndefined()
    expect(ready.errorReason).toBeUndefined()
    expect(ready.httpStatus).toBeUndefined()
    expect(ready.packageVersion).toBe(1)
    expect(ready.models).toEqual([])
    expect(requests).toEqual([manifestUrl, manifestUrl])
  })

  it('keeps package-missing and the HTTP status for a 500 response', async () => {
    const requests = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input) => {
        requests.push(String(input))
        return new Response(null, { status: 500 })
      }),
    )
    const status = await waveModelsStatus()
    expect(status.available).toBe(false)
    expect(status.errorCode).toBe('package-missing')
    expect(status.errorReason).toBe('manifest-http-error')
    expect(status.httpStatus).toBe(500)
    expect(status.detail).toContain('500')
    expect(status.detail).toContain(status.manifestUrl)
    expect(requests).toHaveLength(1)
  })

  it('reports a network failure as package-missing without an HTTP status', async () => {
    const manifestUrl = new URL('/models/wave-classifiers/v1/manifest.json', location.href).href
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const status = await waveModelsStatus()
    expect(status.available).toBe(false)
    expect(status.errorCode).toBe('package-missing')
    expect(status.errorReason).toBe('manifest-network-error')
    expect(status.httpStatus).toBeUndefined()
    expect(status.manifestUrl).toBe(manifestUrl)
    expect(status.detail).toContain(manifestUrl)
    expect(status.detail).toContain('Failed to fetch')
  })

  it('reports broken JSON as an invalid manifest without fetching weights', async () => {
    const requests = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input) => {
        requests.push(String(input))
        return new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } })
      }),
    )
    const status = await waveModelsStatus()
    expect(status.available).toBe(false)
    expect(status.errorCode).toBe('package-invalid')
    expect(status.errorReason).toBe('manifest-invalid-json')
    expect(status.httpStatus).toBe(200)
    expect(status.detail).toContain('not JSON')
    expect(requests).toHaveLength(1)
  })

  it('reports an invalid manifest shape with its manifest URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"format":"wrong"}', { status: 200 })),
    )
    const status = await waveModelsStatus()
    expect(status.available).toBe(false)
    expect(status.errorCode).toBe('package-invalid')
    expect(status.errorReason).toBe('manifest-invalid')
    expect(status.httpStatus).toBe(200)
    expect(status.manifestUrl).toContain('/models/wave-classifiers/v1/manifest.json')
  })
})
