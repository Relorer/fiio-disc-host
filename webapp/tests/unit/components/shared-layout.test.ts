// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import UiPageHeading from '../../../src/ui/UiPageHeading.vue'
import UiFilter from '../../../src/ui/UiFilter.vue'

describe('shared page controls', () => {
  it('keeps navigation in the same slot while the count loads', async () => {
    const header = mount(UiPageHeading, { props: { title: 'Albums', meta: null }, slots: { tabs: '<nav>Music</nav>' } })
    const nav = header.get('nav').element
    await header.setProps({ meta: '13 albums' })
    expect(header.get('nav').element).toBe(nav)
    expect(header.get('p').text()).toBe('13 albums')
    expect(header.findAll('.ui-stack-gap')).toHaveLength(1)
  })

  it('keeps the compact and full size filters synchronized', async () => {
    const filter = mount(UiFilter, {
      props: {
        label: 'Sort',
        modelValue: 'a',
        options: [
          { value: 'a', text: 'First' },
          { value: 'b', text: 'Second' },
        ],
      },
    })
    await filter.get('select').setValue('b')
    expect(filter.get('button[aria-pressed=true]').text()).toBe('Second')
    await filter.get('button[aria-pressed=false]').trigger('click')
    expect(filter.get('select').element.value).toBe('a')
    expect(filter.emitted('update:modelValue')).toEqual([['b'], ['a']])
  })
})
