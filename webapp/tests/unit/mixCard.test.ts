// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import MixCard from '../../src/components/home/MixCard.vue'

async function mountMix() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: {} },
      { path: '/mix/:id', name: 'mix', component: {} },
    ],
  })
  await router.push('/')
  const card = mount(MixCard, {
    global: { plugins: [router] },
    props: {
      title: 'Daily Mix',
      artists: 'Northline, Forma',
      to: { name: 'mix', params: { id: 'daily' } },
      index: 0,
    },
  })
  return { card, router }
}

describe('Home mix card', () => {
  it('plays in place and opens the mix without starting it again', async () => {
    const { card, router } = await mountMix()
    await card.get('button[aria-label="Play Daily Mix"]').trigger('click')
    await flushPromises()
    expect(card.emitted('play')).toEqual([[]])
    expect(router.currentRoute.value.path).toBe('/')

    await card.get('a[aria-label="Open Daily Mix"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/mix/daily')
    expect(card.emitted('play')).toHaveLength(1)
  })

  it('shows the title once and includes available artists in the tooltip', async () => {
    const { card } = await mountMix()
    expect(card.text()).toBe('Daily Mix')
    expect(card.get('a').attributes('title')).toBe('Daily Mix — Northline, Forma')
    await card.setProps({ artists: null })
    expect(card.get('a').attributes('title')).toBe('Daily Mix')
  })
})
