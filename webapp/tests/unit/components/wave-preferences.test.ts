// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { chooseLocale } from '../../../src/i18n'
import {
  effectiveWavePreferences,
  resetWavePreferences,
  setWavePreference,
  wavePreferences,
} from '../../../src/stores/wavePreferences'
import WavePreferences from '../../../src/views/WavePreferences.vue'

describe('WavePreferences', () => {
  beforeEach(() => {
    resetWavePreferences()
    chooseLocale('en')
  })

  afterEach(() => {
    resetWavePreferences()
    chooseLocale('en')
    vi.restoreAllMocks()
  })

  it('shows four groups with every option and the current choices checked', () => {
    setWavePreference('mood', 'calm')
    setWavePreference('language', 'ru')
    setWavePreference('familiarity', 'discovery')
    setWavePreference('activity', 'work')
    const wrapper = mount(WavePreferences)

    const groups = wrapper.findAll('fieldset')
    expect(groups.map((group) => group.find('legend').text())).toEqual([
      'Mood',
      'Language',
      'Familiar & new',
      'Activity',
    ])
    expect(groups.map((group) => group.findAll('input[type="radio"]').length)).toEqual([5, 5, 3, 4])
    const labels = groups.map((group) => group.findAll('label').map((label) => label.text()))
    expect(labels[0]).toEqual(['Any', 'Energetic', 'Happy', 'Calm', 'Sad'])
    expect(labels[1]).toEqual(['Auto (Foreign)', 'Any', 'Russian', 'Foreign', 'Instrumental'])
    expect(labels[2]).toEqual(['Balanced', 'Favorites', 'Discovery'])
    expect(labels[3]).toEqual(['Any', 'Workout', 'Sleep', 'Work'])

    expect(
      wrapper
        .findAll('input[type="radio"]:checked')
        .map((input) => `${input.attributes('name')}:${input.attributes('value')}`),
    ).toEqual(['wave-mood:calm', 'wave-language:ru', 'wave-familiarity:discovery', 'wave-activity:work'])
    expect(wrapper.find('details').attributes('open')).toBeDefined()
  })

  it('shows automatic language with the locale value, follows locale changes and pins on click', async () => {
    const wrapper = mount(WavePreferences)
    const languageGroup = () => {
      const group = wrapper.findAll('fieldset')[1]
      if (!group) throw new Error('language group missing')
      return group
    }

    expect(wavePreferences.value.language).toBe('auto')
    expect(effectiveWavePreferences.value.language).toBe('foreign')
    expect(wrapper.find('input[name="wave-language"][value="auto"]').element).toHaveProperty('checked', true)
    expect(languageGroup().get('label').text()).toBe('Auto (Foreign)')

    // Another axis never pins automatic language.
    await wrapper.find('input[name="wave-mood"][value="happy"]').setValue()
    expect(wavePreferences.value.mood).toBe('happy')
    expect(wavePreferences.value.language).toBe('auto')

    // Switching the interface moves the automatic choice and the effective profile.
    chooseLocale('ru')
    await vi.waitFor(async () => {
      await nextTick()
      expect(languageGroup().get('label').text()).toBe('Авто (Русскоязычные)')
    })
    expect(effectiveWavePreferences.value.language).toBe('ru')
    expect(wrapper.find('input[name="wave-language"][value="auto"]').element).toHaveProperty('checked', true)

    // Clicking the current computed language pins exactly that mode.
    await wrapper.find('input[name="wave-language"][value="ru"]').setValue()
    expect(wavePreferences.value.language).toBe('ru')
    expect(wrapper.find('input[name="wave-language"][value="ru"]').element).toHaveProperty('checked', true)

    // The manual choice stays pinned when the interface changes back.
    chooseLocale('en')
    await vi.waitFor(async () => {
      await nextTick()
      expect(languageGroup().get('label').text()).toBe('Auto (Foreign)')
    })
    expect(wavePreferences.value.language).toBe('ru')
    expect(effectiveWavePreferences.value.language).toBe('ru')
    expect(wrapper.find('input[name="wave-language"][value="ru"]').element).toHaveProperty('checked', true)
    expect(wrapper.find('input[name="wave-language"][value="auto"]').element).toHaveProperty('checked', false)
  })

  it('applies a change immediately and resets to defaults', async () => {
    const wrapper = mount(WavePreferences)
    const happy = wrapper.find('input[name="wave-mood"][value="happy"]')
    await happy.setValue()
    expect(wavePreferences.value.mood).toBe('happy')
    expect(wrapper.find('input[name="wave-mood"][value="happy"]').element).toHaveProperty('checked', true)

    const workout = wrapper.find('input[name="wave-activity"][value="workout"]')
    await workout.setValue()
    expect(wavePreferences.value.activity).toBe('workout')

    const reset = wrapper.findAll('button').find((button) => button.text() === 'Reset')
    expect(reset).toBeDefined()
    await reset?.trigger('click')
    expect(wavePreferences.value).toEqual({
      mood: 'any',
      language: 'auto',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(wrapper.find('input[name="wave-mood"][value="any"]').element).toHaveProperty('checked', true)
    expect(wrapper.find('input[name="wave-activity"][value="any"]').element).toHaveProperty('checked', true)
    expect(wrapper.find('input[name="wave-language"][value="auto"]').element).toHaveProperty('checked', true)
  })

  it('renders Russian labels without raw keys', async () => {
    const wrapper = mount(WavePreferences)
    chooseLocale('ru')
    await vi.waitFor(async () => {
      await nextTick()
      expect(wrapper.text()).toContain('Настроение')
    })
    const text = wrapper.text()
    for (const value of [
      'Авто (Русскоязычные)',
      'Любое',
      'Бодрое',
      'Весёлое',
      'Спокойное',
      'Грустное',
      'Любой',
      'Русскоязычные',
      'Иностранные',
      'Без слов',
      'Баланс',
      'Любимое',
      'Незнакомое',
      'Тренировка',
      'Сон',
      'Работа',
      'Сбросить',
    ]) {
      expect(text).toContain(value)
    }
    expect(text).not.toContain('wave_pref_')
  })
})
