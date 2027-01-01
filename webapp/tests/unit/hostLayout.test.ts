import { describe, expect, it } from 'vitest'
import {
  canMoveHostTab,
  clampHostSplitRatio,
  createHostPane,
  findHostPane,
  findHostPaneForTab,
  hostLayoutPanes,
  hostLayoutTabIds,
  hostTabDropZone,
  moveHostTab,
  removeHostTab,
  resizeHostSplit,
  responsiveHostDropZone,
  splitHostPane,
  type HostLayoutNode,
  type HostSplitNode,
  type HostTabMoveIds,
} from '../../src/domain/hostLayout'

const ids = (number: number): HostTabMoveIds => ({
  newPaneId: `pane-${number}`,
  newPaneNumber: number,
  splitId: `split-${number}`,
})

function rootPane(): HostLayoutNode {
  return createHostPane('pane-1', 1, ['t1', 't2'], 't1')
}

describe('Host split layout tree', () => {
  it('detects drop zones from pointer position and adapts them on narrow screens', () => {
    const rect = { left: 100, top: 50, width: 200, height: 200 }
    expect(hostTabDropZone({ x: 200, y: 150 }, rect)).toBe('center')
    expect(hostTabDropZone({ x: 110, y: 150 }, rect)).toBe('left')
    expect(hostTabDropZone({ x: 290, y: 150 }, rect)).toBe('right')
    expect(hostTabDropZone({ x: 200, y: 60 }, rect)).toBe('top')
    expect(hostTabDropZone({ x: 200, y: 240 }, rect)).toBe('bottom')
    expect(hostTabDropZone({ x: 0, y: 0 }, rect)).toBe('center')
    expect(responsiveHostDropZone('left', true)).toBe('top')
    expect(responsiveHostDropZone('right', true)).toBe('bottom')
    expect(responsiveHostDropZone('left', false)).toBe('left')
    expect(responsiveHostDropZone('center', true)).toBe('center')
  })

  it('clamps ratios with a usable minimum size on both sides', () => {
    expect(clampHostSplitRatio(0)).toBe(0.12)
    expect(clampHostSplitRatio(1)).toBe(0.88)
    expect(clampHostSplitRatio(0.5)).toBe(0.5)
    expect(clampHostSplitRatio(0.75, 400)).toBeCloseTo(0.7)
    expect(clampHostSplitRatio(0.1, 400)).toBeCloseTo(0.3)
    expect(clampHostSplitRatio(Number.NaN)).toBe(0.5)
  })

  it('splits a pane on every edge and nests arbitrary branches', () => {
    const base = rootPane()
    expect(splitHostPane(base, 'pane-1', 'right', createHostPane('pane-2', 2, ['t3']), 'split-1')).toMatchObject({
      kind: 'split',
      axis: 'row',
      first: { id: 'pane-1' },
      second: { id: 'pane-2' },
    })
    const left = splitHostPane(base, 'pane-1', 'left', createHostPane('pane-2', 2, ['t3']), 'split-1') as HostSplitNode
    expect(left.first.kind === 'pane' && left.first.id).toBe('pane-2')
    const top = splitHostPane(base, 'pane-1', 'top', createHostPane('pane-2', 2, ['t3']), 'split-1') as HostSplitNode
    expect(top.axis).toBe('column')
    expect(top.first.kind === 'pane' && top.first.id).toBe('pane-2')
    const bottom = splitHostPane(
      base,
      'pane-1',
      'bottom',
      createHostPane('pane-2', 2, ['t3']),
      'split-1',
    ) as HostSplitNode
    expect(bottom.second.kind === 'pane' && bottom.second.id).toBe('pane-2')

    let tree: HostLayoutNode = createHostPane('pane-1', 1, ['t1', 't2', 't3'], 't1')
    const second = moveHostTab(tree, 't3', 'pane-1', 'right', ids(2))
    expect(second).not.toBeNull()
    if (!second) return
    tree = second
    const third = moveHostTab(tree, 't2', 'pane-1', 'bottom', ids(3))
    expect(third).not.toBeNull()
    if (!third) return
    tree = third
    expect(hostLayoutPanes(tree).map((pane) => pane.id)).toEqual(['pane-1', 'pane-3', 'pane-2'])
    expect(findHostPaneForTab(tree, 't3')?.id).toBe('pane-2')
    expect(findHostPaneForTab(tree, 't2')?.id).toBe('pane-3')
    expect(hostLayoutTabIds(tree)).toEqual(['t1', 't2', 't3'])
  })

  it('moves tabs to own and other edges, merges at the center, and collapses empty panes', () => {
    const base = rootPane()
    expect(moveHostTab(base, 't1', 'pane-1', 'right', ids(2))).not.toBeNull()
    const single = createHostPane('pane-1', 1, ['t1'], 't1')
    expect(canMoveHostTab(single, 't1', 'pane-1', 'right')).toBe(false)
    expect(canMoveHostTab(single, 't1', 'pane-1', 'center')).toBe(false)
    expect(moveHostTab(single, 't1', 'pane-1', 'bottom', ids(2))).toBeNull()

    const split = moveHostTab(base, 't2', 'pane-1', 'right', ids(2))
    expect(split).not.toBeNull()
    if (!split) return
    expect(hostLayoutPanes(split)[0]).toMatchObject({ id: 'pane-1', tabs: ['t1'], activeTabId: 't1' })
    expect(hostLayoutPanes(split)[1]).toMatchObject({ id: 'pane-2', tabs: ['t2'], activeTabId: 't2' })

    // Moving the last tab out of pane-2 merges it into pane-1 and collapses the branch.
    const merged = moveHostTab(split, 't2', 'pane-1', 'center', ids(3))
    expect(merged).not.toBeNull()
    if (!merged) return
    expect(merged.kind).toBe('pane')
    expect(hostLayoutPanes(merged)).toHaveLength(1)
    expect(findHostPane(merged, 'pane-1')).toMatchObject({ tabs: ['t1', 't2'], activeTabId: 't2' })
    expect(findHostPane(merged, 'pane-2')).toBeNull()

    // Closing the final tab of a pane collapses nested branches too.
    let nested: HostLayoutNode = rootPane()
    const moved = moveHostTab(nested, 't2', 'pane-1', 'right', ids(2))
    expect(moved).not.toBeNull()
    if (!moved) return
    nested = splitHostPane(moved, 'pane-2', 'bottom', createHostPane('pane-3', 3, ['t3']), 'split-3')
    const removed = removeHostTab(nested, 'pane-2', 't2')
    expect(removed.pane).toBeNull()
    if (!removed.root) return
    expect(hostLayoutPanes(removed.root)).toHaveLength(2)
    expect(findHostPane(removed.root, 'pane-3')).toMatchObject({ tabs: ['t3'] })
    const removedAgain = removeHostTab(removed.root, 'pane-3', 't3')
    expect(removedAgain.root?.kind).toBe('pane')
    if (!removedAgain.root) return
    expect(hostLayoutTabIds(removedAgain.root)).toEqual(['t1'])
  })

  it('resizes only the requested split within bounds', () => {
    const base = rootPane()
    const tree = splitHostPane(base, 'pane-1', 'right', createHostPane('pane-2', 2, ['t3']), 'split-1')
    const resized = resizeHostSplit(tree, 'split-1', 0.2) as HostSplitNode
    expect(resized.ratio).toBe(0.2)
    expect(resizeHostSplit(tree, 'missing', 0.2)).toBe(tree)
    expect((resizeHostSplit(tree, 'split-1', 0.99) as HostSplitNode).ratio).toBe(0.88)
  })
})
