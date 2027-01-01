// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { chooseLocale } from '../../../src/i18n'
import { resetWavePreferences, setWavePreference, wavePreferences } from '../../../src/stores/wavePreferences'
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
    expect(groups.map((group) => group.findAll('input[type="radio"]').length)).toEqual([5, 4, 3, 4])
    const labels = groups.map((group) => group.findAll('label').map((label) => label.text()))
    expect(labels[0]).toEqual(['Any', 'Energetic', 'Happy', 'Calm', 'Sad'])
    expect(labels[1]).toEqual(['Any', 'Russian', 'Foreign', 'Instrumental'])
    expect(labels[2]).toEqual(['Balanced', 'Favorites', 'Discovery'])
    expect(labels[3]).toEqual(['Any', 'Workout', 'Sleep', 'Work'])

    expect(
      wrapper
        .findAll('input[type="radio"]:checked')
        .map((input) => `${input.attributes('name')}:${input.attributes('value')}`),
    ).toEqual(['wave-mood:calm', 'wave-language:ru', 'wave-familiarity:discovery', 'wave-activity:work'])
    expect(wrapper.find('details').attributes('open')).toBeDefined()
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
      language: 'any',
      familiarity: 'balanced',
      activity: 'any',
    })
    expect(wrapper.find('input[name="wave-mood"][value="any"]').element).toHaveProperty('checked', true)
    expect(wrapper.find('input[name="wave-activity"][value="any"]').element).toHaveProperty('checked', true)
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
