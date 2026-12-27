/** Interface strings only: device metadata is never translated. The locale is
 * a browser preference; without one the player's own language is adopted, and
 * English is the default (owner, round 10: not the browser's language). */
import { ref, shallowRef, watchEffect } from 'vue'
import { en, type MessageKey, type PluralForms } from './en'
import { isolateName } from '../domain/scripts'
import { onPreferencesSynced, readPreference, writePreference } from '../lib/storage'

export type { MessageKey } from './en'
export type LocaleMessages = Record<MessageKey, string | PluralForms>
export const LOCALES = { en: true, ru: true } as const
export type Locale = keyof typeof LOCALES

const STORAGE_KEY = 'disc-player.language'
const loadedLocales: Partial<Record<Locale, LocaleMessages>> = { en }
const activeMessages = shallowRef<Partial<LocaleMessages>>(en)

function isLocale(value: unknown): value is Locale {
  return value === 'en' || value === 'ru'
}

async function ensureLocaleLoaded(value: Locale): Promise<void> {
  const cached = loadedLocales[value]
  if (cached) {
    if (locale.value === value) activeMessages.value = cached
    return
  }
  if (value === 'ru') {
    const mod = await import('./ru')
    loadedLocales.ru = mod.ru
    if (locale.value === 'ru') activeMessages.value = mod.ru
  }
}

const saved = readPreference(STORAGE_KEY)
export const locale = ref<Locale>(isLocale(saved) ? saved : 'en')
let explicit = isLocale(saved)

watchEffect(() => {
  if (typeof document !== 'undefined') document.documentElement.lang = locale.value
  const current = locale.value
  const cached = loadedLocales[current]
  if (cached) {
    activeMessages.value = cached
  } else {
    void ensureLocaleLoaded(current)
  }
})

/** Adopts the player's language unless the user already chose one. */
export function adoptPlayerLanguage(language: string | null): void {
  if (!explicit && language && isLocale(language)) locale.value = language
}

export function chooseLocale(value: Locale): void {
  explicit = true
  locale.value = value
  writePreference(STORAGE_KEY, value)
  void ensureLocaleLoaded(value)
}

onPreferencesSynced(() => {
  const next = readPreference(STORAGE_KEY)
  if (isLocale(next)) {
    explicit = true
    locale.value = next
    void ensureLocaleLoaded(next)
  }
})

function pick(value: string | PluralForms, count: unknown): string {
  if (typeof value === 'string') return value
  const category = typeof count === 'number' ? new Intl.PluralRules(locale.value).select(count) : 'other'
  return value[category] ?? value.other
}

export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  const template = pick(activeMessages.value[key] ?? en[key], params.count)
  // Names from the collection keep their order next to the message's own text (src/domain/scripts.ts).
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    if (!(name in params)) return match
    const value = params[name]
    return typeof value === 'string' ? isolateName(value) : String(value)
  })
}
