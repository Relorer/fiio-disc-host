// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import HostFilePreviewDialog from '../../../src/views/HostFilePreviewDialog.vue'
import { readHostText, saveHostText } from '../../../src/stores/hostFileActions'
import type { ManifestEntry } from '../../../src/cardmode/scan'

vi.mock('../../../src/stores/hostFileActions', () => ({
  readHostText: vi.fn(),
  saveHostText: vi.fn(),
}))
vi.mock('../../../src/stores/download', () => ({ downloadFromPlayer: vi.fn() }))

const entry: ManifestEntry = {
  name: 'notes.txt',
  path: '/Music/notes.txt',
  is_dir: 0,
  size: 5,
  mtime: 100,
}

const textRead = (text: string, etag: string | null = '"v1"') =>
  Promise.resolve({ ok: true as const, text, etag, status: 200 })

function stubConfirm(...values: boolean[]) {
  const fn = vi.fn<(message?: string) => boolean>()
  for (const value of values) fn.mockReturnValueOnce(value)
  Object.defineProperty(window, 'confirm', { configurable: true, writable: true, value: fn })
  return fn
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function mountPreview(legacy = false) {
  return mount(HostFilePreviewDialog, {
    props: { entry, legacy },
    global: { stubs: { teleport: true } },
  })
}

it('reads bounded UTF-8 text and saves only with If-Match using the fresh ETag', async () => {
  vi.mocked(readHostText).mockReturnValue(textRead('hello'))
  vi.mocked(saveHostText)
    .mockResolvedValueOnce({ ok: true, status: 204, etag: '"v2"', refreshed: true })
    .mockResolvedValueOnce({ ok: true, status: 204, etag: '"v3"', refreshed: true })
  const wrapper = mountPreview()
  try {
    await flushPromises()
    const textarea = wrapper.get('textarea')
    expect((textarea.element as HTMLTextAreaElement).value).toBe('hello')
    expect(textarea.attributes('readonly')).toBeUndefined()
    await textarea.setValue('hello world')
    const save = wrapper.findAll('button').find((button) => button.text() === 'Save')
    if (!save) throw new Error('Save button missing')
    expect(save.attributes('disabled')).toBeUndefined()
    await save.trigger('click')
    await flushPromises()
    expect(saveHostText).toHaveBeenCalledWith('/Music/notes.txt', 'hello world', '"v1"')
    expect(wrapper.text()).toContain('Saved.')

    await textarea.setValue('hello again')
    await textarea.trigger('keydown', { key: 's', ctrlKey: true })
    await flushPromises()
    expect(saveHostText).toHaveBeenLastCalledWith('/Music/notes.txt', 'hello again', '"v2"')
  } finally {
    wrapper.unmount()
  }
})

it('keeps the draft and reports a conflict without overwriting', async () => {
  vi.mocked(readHostText).mockReturnValue(textRead('original'))
  vi.mocked(saveHostText).mockResolvedValue({ ok: false, status: 412, failure: 'conflict', refreshed: false })
  const confirm = stubConfirm(true)
  const wrapper = mountPreview()
  try {
    await flushPromises()
    await wrapper.get('textarea').setValue('my draft')
    const save = wrapper.findAll('button').find((button) => button.text() === 'Save')
    await save?.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('changed elsewhere')
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('my draft')
    expect(save?.attributes('disabled')).toBeUndefined()

    vi.mocked(readHostText).mockReturnValue(textRead('remote version', '"v3"'))
    const reload = wrapper.findAll('button').find((button) => button.text() === 'Reload')
    await reload?.trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalled()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('remote version')
  } finally {
    wrapper.unmount()
  }
})

it('guards unsaved changes before closing or reloading', async () => {
  vi.mocked(readHostText).mockReturnValue(textRead('original'))
  const confirm = stubConfirm(false, true)
  const wrapper = mountPreview()
  try {
    await flushPromises()
    await wrapper.get('textarea').setValue('unsaved')
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
    const close = wrapper.get('button[aria-label="Close"]')
    await close.trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()
    await close.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(confirm).toHaveBeenCalledTimes(2)
  } finally {
    wrapper.unmount()
  }
})

it('disables editing on legacy hosts, missing validators and non-text files', async () => {
  vi.mocked(readHostText).mockReturnValue(textRead('legacy text'))
  const legacy = mountPreview(true)
  try {
    await flushPromises()
    expect(legacy.get('textarea').attributes('readonly')).toBeDefined()
    expect(legacy.text()).toContain('Editing text is unavailable on older players.')
    const save = legacy.findAll('button').find((button) => button.text() === 'Save')
    expect(save?.attributes('disabled')).toBeDefined()
  } finally {
    legacy.unmount()
  }

  vi.mocked(readHostText).mockReturnValue(textRead('no etag', null))
  const noValidator = mountPreview(false)
  try {
    await flushPromises()
    expect(noValidator.get('textarea').attributes('readonly')).toBeDefined()
    expect(noValidator.text()).toContain('no version tag')
  } finally {
    noValidator.unmount()
  }

  vi.mocked(readHostText).mockReturnValue(Promise.resolve({ ok: false, reason: 'not-text', status: 200 }))
  const binary = mountPreview(false)
  try {
    await flushPromises()
    expect(binary.text()).toContain('not valid UTF-8 text')
    expect(binary.find('textarea').exists()).toBe(false)
  } finally {
    binary.unmount()
  }
})

it('does not fetch oversized text previews and offers image/audio/video previews', async () => {
  const large: ManifestEntry = { ...entry, size: 300 * 1024 }
  const wrapper = mount(HostFilePreviewDialog, {
    props: { entry: large, legacy: false },
    global: { stubs: { teleport: true } },
  })
  try {
    await flushPromises()
    expect(readHostText).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('too large')
  } finally {
    wrapper.unmount()
  }

  for (const [name, selector] of [
    ['cover.png', 'img'],
    ['song.flac', 'audio'],
    ['clip.mp4', 'video'],
  ] as const) {
    const media = mount(HostFilePreviewDialog, {
      props: { entry: { ...entry, name, path: `/Music/${name}` }, legacy: false },
      global: { stubs: { teleport: true } },
    })
    await flushPromises()
    expect(media.find(selector).exists()).toBe(true)
    expect(readHostText).not.toHaveBeenCalled()
    media.unmount()
  }
})

it('keeps an oversized UTF-8 draft in the editor without publishing it', async () => {
  vi.mocked(readHostText).mockReturnValue(textRead('hello'))
  const wrapper = mountPreview()
  try {
    await flushPromises()
    const editor = wrapper.get('textarea')
    const draft = 'я'.repeat(140000)
    await editor.setValue(draft)
    await editor.trigger('keydown', { key: 's', ctrlKey: true })
    expect(wrapper.text()).toContain('256 KiB')
    expect(saveHostText).not.toHaveBeenCalled()
    expect(editor.element.value).toBe(draft)
  } finally {
    wrapper.unmount()
  }
})
