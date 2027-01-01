import { describe, expect, it } from 'vitest'
import { checkModelLicense, loadManifest, MAX_PACKAGE_FILE_BYTES } from '../../scripts/prepare-wave-models.mjs'

describe('wave model package manifest', () => {
  const manifest = loadManifest()

  it('allows the BSD-3-Clause AST package and checks pointer, size and license', () => {
    const ast = manifest.models.find((model) => model.id === 'ast-audioset')
    expect(checkModelLicense(ast, manifest.allowedLicenses)).toBeNull()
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

  it('matches the pinned AST and MMS descriptors and file hashes', () => {
    const ast = manifest.models.find((model) => model.id === 'ast-audioset')
    const mms = manifest.models.find((model) => model.id === 'mms-lid')
    expect(ast.repository).toBe('Xenova/ast-finetuned-audioset-10-10-0.4593')
    expect(ast.revision).toBe('249a1fbf0286b40e7f1ed687a8ae396997bf7dc6')
    expect(ast.dtype).toBe('q8')
    expect(ast.files.find((file) => file.path.endsWith('model_quantized.onnx'))).toMatchObject({
      bytes: 90807386,
      sha256: '807d244b58a30eaa89f0a721fb841619c696857aabe4eac93769bd0b61497f61',
    })
    expect(mms.repository).toBe('Xenova/mms-lid-126')
    expect(mms.revision).toBe('0a867d6b271b76c068b2ce43f7ecebb76c58205d')
    expect(mms.files.find((file) => file.path.endsWith('model_quantized.onnx'))).toMatchObject({
      bytes: 973919443,
      sha256: '91518d5d1d91b224e21a16b55692d1cec28b18d2c0956f3031ff2dc1be42a03c',
    })
  })

  it('refuses the CC-BY-NC-4.0 MMS-LID package before publishing', () => {
    const mms = manifest.models.find((model) => model.id === 'mms-lid')
    const error = checkModelLicense(mms, manifest.allowedLicenses)
    expect(error).toContain('CC-BY-NC-4.0')
    expect(error).toContain('not in the allowed list')
  })
})
