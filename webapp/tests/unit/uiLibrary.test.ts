// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import UiChoiceGroup from '../../src/ui/UiChoiceGroup.vue'
import UiIconButton from '../../src/ui/UiIconButton.vue'
import UiSectionHeader from '../../src/ui/UiSectionHeader.vue'
import UiProgress from '../../src/ui/UiProgress.vue'

it('emits the selected value and names each option in its language', async () => {
  const group = mount(UiChoiceGroup, {
    props: {
      label: 'Language',
      variant: 'tiles',
      modelValue: 'a',
      options: [
        { value: 'a', text: 'A' },
        { value: 'b', text: 'B', lang: 'en' },
      ],
    },
  })
  expect(group.get('[aria-pressed=true]').text()).toBe('A')
  await group.get('[lang=en]').trigger('click')
  expect(group.emitted('update:modelValue')).toEqual([['b']])
})
it('only fills a pressed toggle and leaves ordinary actions unpressed', async () => {
  const button = mount(UiIconButton, { props: { label: 'Play', icon: 'play', fill: true, variant: 'outlined' } })
  expect(button.attributes('aria-pressed')).toBeUndefined()
  await button.setProps({ pressed: true })
  expect(button.get('svg').classes()).toContain('fill-current')
})
it('distinguishes an empty section from an unknown count', async () => {
  const header = mount(UiSectionHeader, {
    props: { title: 'Queue' },
    global: { stubs: { RouterLink: true } },
    slots: { default: 'Clear' },
  })
  expect(header.get('h2').text()).toBe('Queue')
  expect(header.text()).toContain('Clear')
  await header.setProps({ count: 0, to: '/uploads' })
  expect(header.get('router-link-stub').attributes('to')).toBe('/uploads')
  expect(header.get('h2').text()).toContain('0')
})
it('keeps unknown progress indeterminate and displays a known zero', async () => {
  const bar = mount(UiProgress, { props: { label: 'Download', max: 0 } })
  expect(bar.attributes('value')).toBeUndefined()
  await bar.setProps({ max: 100, value: 0 })
  expect(bar.attributes('value')).toBe('0')
})
