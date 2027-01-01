/**
 * Arbitrary nested split layout for the Host file workspace. Pure tree helpers:
 * panes are leaves that own tab ids, split nodes hold an axis and a ratio.
 * Empty panes collapse their now-single-child branch automatically.
 */

export type HostSplitAxis = 'row' | 'column'
export type HostTabDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center'

export interface HostPaneNode {
  kind: 'pane'
  id: string
  /** Stable number shown in labels and data-testid host-pane-N. */
  number: number
  tabs: string[]
  activeTabId: string
}

export interface HostSplitNode {
  kind: 'split'
  id: string
  axis: HostSplitAxis
  ratio: number
  first: HostLayoutNode
  second: HostLayoutNode
}

export type HostLayoutNode = HostPaneNode | HostSplitNode

export const HOST_SPLIT_MIN_RATIO = 0.12
export const HOST_SPLIT_MAX_RATIO = 0.88
export const HOST_SPLIT_MIN_PANE_PX = 120
/** Smallest pane that still shows its header, controls and one full file tile. */
export const HOST_PANE_MIN_WIDTH = 280
export const HOST_PANE_MIN_HEIGHT = 280
/** Compact phone chrome needs slightly less vertical room than desktop. */
export const HOST_PANE_MIN_HEIGHT_NARROW = 270
export const HOST_SPLIT_DIVIDER_PX = 12
/** Comfortable leaf extent used to leave room for pointer and keyboard resizing. */
export const HOST_PANE_PREFERRED_WIDTH = 340
export const HOST_PANE_PREFERRED_HEIGHT = 340
export const HOST_PANE_PREFERRED_HEIGHT_NARROW = 281
/** Cap ratio-derived workspace growth so deeply nested branches stay practical. */
export const HOST_LAYOUT_STRETCH = 1.5

export interface HostRect {
  left: number
  top: number
  width: number
  height: number
}

export interface HostPoint {
  x: number
  y: number
}

export function createHostPane(id: string, number: number, tabs: string[], activeTabId = tabs[0] ?? ''): HostPaneNode {
  return { kind: 'pane', id, number, tabs: [...tabs], activeTabId }
}

export function hostLayoutPanes(node: HostLayoutNode): HostPaneNode[] {
  if (node.kind === 'pane') return [node]
  return [...hostLayoutPanes(node.first), ...hostLayoutPanes(node.second)]
}

export function hostLayoutTabIds(node: HostLayoutNode): string[] {
  return hostLayoutPanes(node).flatMap((pane) => pane.tabs)
}

export function findHostPane(node: HostLayoutNode, paneId: string): HostPaneNode | null {
  if (node.kind === 'pane') return node.id === paneId ? node : null
  return findHostPane(node.first, paneId) ?? findHostPane(node.second, paneId)
}

export function findHostPaneForTab(node: HostLayoutNode, tabId: string): HostPaneNode | null {
  if (node.kind === 'pane') return node.tabs.includes(tabId) ? node : null
  return findHostPaneForTab(node.first, tabId) ?? findHostPaneForTab(node.second, tabId)
}

export function findHostSplit(node: HostLayoutNode, splitId: string): HostSplitNode | null {
  if (node.kind === 'pane') return null
  if (node.id === splitId) return node
  return findHostSplit(node.first, splitId) ?? findHostSplit(node.second, splitId)
}

/** Clamp a split ratio, keeping both sides at least a usable size when measured. */
export function clampHostSplitRatio(ratio: number, totalPx = 0, minPanePx = HOST_SPLIT_MIN_PANE_PX): number {
  const safe = Number.isFinite(ratio) ? ratio : 0.5
  let min = HOST_SPLIT_MIN_RATIO
  let max = HOST_SPLIT_MAX_RATIO
  if (totalPx > 0 && minPanePx > 0) {
    const measured = Math.min(0.45, minPanePx / totalPx)
    min = Math.max(min, measured)
    max = Math.min(max, 1 - min)
  }
  if (max < min) return 0.5
  return Math.min(max, Math.max(min, safe))
}

export interface HostLayoutExtent {
  width: number
  height: number
}

/** Narrow screens stack horizontal splits, matching HostSplitLayout's CSS. */
export function effectiveHostSplitAxis(axis: HostSplitAxis, narrow = false): HostSplitAxis {
  return narrow && axis === 'row' ? 'column' : axis
}

/** Minimum workspace extent that keeps every pane at a usable size. */
export function hostLayoutMinimum(node: HostLayoutNode, narrow = false): HostLayoutExtent {
  if (node.kind === 'pane') {
    return { width: HOST_PANE_MIN_WIDTH, height: narrow ? HOST_PANE_MIN_HEIGHT_NARROW : HOST_PANE_MIN_HEIGHT }
  }
  const first = hostLayoutMinimum(node.first, narrow)
  const second = hostLayoutMinimum(node.second, narrow)
  if (effectiveHostSplitAxis(node.axis, narrow) === 'row') {
    return {
      width: first.width + second.width + HOST_SPLIT_DIVIDER_PX,
      height: Math.max(first.height, second.height),
    }
  }
  return {
    width: Math.max(first.width, second.width),
    height: first.height + second.height + HOST_SPLIT_DIVIDER_PX,
  }
}

/**
 * Preferred extent for a topology, independent of divider ratios so resizing
 * a divider never changes the workspace's own height or width. Each split is
 * treated as an equal split of its two child subtrees.
 */
export function hostLayoutPreferredExtent(node: HostLayoutNode, narrow = false): HostLayoutExtent {
  if (node.kind === 'pane') {
    return {
      width: HOST_PANE_PREFERRED_WIDTH,
      height: narrow ? HOST_PANE_PREFERRED_HEIGHT_NARROW : HOST_PANE_PREFERRED_HEIGHT,
    }
  }
  const first = hostLayoutPreferredExtent(node.first, narrow)
  const second = hostLayoutPreferredExtent(node.second, narrow)
  if (effectiveHostSplitAxis(node.axis, narrow) === 'row') {
    return {
      width: 2 * Math.max(first.width, second.width) + HOST_SPLIT_DIVIDER_PX,
      height: Math.max(first.height, second.height),
    }
  }
  return {
    width: Math.max(first.width, second.width),
    height: 2 * Math.max(first.height, second.height) + HOST_SPLIT_DIVIDER_PX,
  }
}

/**
 * Workspace extent used by the view: at least the tree minimum, stretched
 * toward comfortable pane sizes but capped so deep nesting stays scrollable
 * rather than exploding proportionally to nested split ratios.
 */
export function hostLayoutExtent(node: HostLayoutNode, narrow = false): HostLayoutExtent {
  const minimum = hostLayoutMinimum(node, narrow)
  const preferred = hostLayoutPreferredExtent(node, narrow)
  return {
    width: minimum.width,
    height: Math.max(minimum.height, Math.min(preferred.height, Math.ceil(minimum.height * HOST_LAYOUT_STRETCH))),
  }
}

export interface HostSplitRatioBounds {
  axis: HostSplitAxis
  firstMin: number
  secondMin: number
  min: number
  max: number
}

/** Usable divider bounds derived from both child subtrees' minimum extents. */
export function hostSplitRatioBounds(node: HostSplitNode, totalPx: number, narrow = false): HostSplitRatioBounds {
  const axis = effectiveHostSplitAxis(node.axis, narrow)
  const first = hostLayoutMinimum(node.first, narrow)
  const second = hostLayoutMinimum(node.second, narrow)
  const firstMin = axis === 'row' ? first.width : first.height
  const secondMin = axis === 'row' ? second.width : second.height
  const needed = firstMin + secondMin
  if (totalPx <= 0) {
    return { axis, firstMin, secondMin, min: HOST_SPLIT_MIN_RATIO, max: HOST_SPLIT_MAX_RATIO }
  }
  if (totalPx < needed) {
    const ratio = needed > 0 ? firstMin / needed : 0.5
    return { axis, firstMin, secondMin, min: ratio, max: ratio }
  }
  const min = Math.max(HOST_SPLIT_MIN_RATIO, firstMin / totalPx)
  const max = Math.min(HOST_SPLIT_MAX_RATIO, 1 - secondMin / totalPx)
  if (max < min) {
    const ratio = needed > 0 ? firstMin / needed : 0.5
    return { axis, firstMin, secondMin, min: ratio, max: ratio }
  }
  return { axis, firstMin, secondMin, min, max }
}

export function clampHostSplitRatioForTree(
  node: HostSplitNode,
  ratio: number,
  totalPx: number,
  narrow = false,
): number {
  const bounds = hostSplitRatioBounds(node, totalPx, narrow)
  const safe = Number.isFinite(ratio) ? ratio : 0.5
  return Math.min(bounds.max, Math.max(bounds.min, safe))
}

export interface HostPaneBox {
  pane: HostPaneNode
  x: number
  y: number
  width: number
  height: number
}

export interface HostDividerBox {
  split: HostSplitNode
  axis: HostSplitAxis
  orientation: 'vertical' | 'horizontal'
  x: number
  y: number
  width: number
  height: number
  available: number
  ratio: number
  bounds: HostSplitRatioBounds
}

export interface HostLayoutGeometry {
  panes: HostPaneBox[]
  dividers: HostDividerBox[]
}

/** Place every pane and divider in pixels for the given workspace size. */
export function hostLayoutGeometry(
  root: HostLayoutNode,
  width: number,
  height: number,
  narrow = false,
): HostLayoutGeometry {
  const panes: HostPaneBox[] = []
  const dividers: HostDividerBox[] = []
  const containerWidth = Math.max(0, width)
  const containerHeight = Math.max(0, height)

  function place(node: HostLayoutNode, x: number, y: number, w: number, h: number): void {
    if (node.kind === 'pane') {
      panes.push({ pane: node, x, y, width: Math.max(0, w), height: Math.max(0, h) })
      return
    }
    const axis = effectiveHostSplitAxis(node.axis, narrow)
    const total = axis === 'row' ? w : h
    const divider = Math.min(HOST_SPLIT_DIVIDER_PX, Math.max(0, total))
    const available = Math.max(0, total - divider)
    const bounds = hostSplitRatioBounds(node, available, narrow)
    const stored = Number.isFinite(node.ratio) ? node.ratio : 0.5
    const ratio = Math.min(bounds.max, Math.max(bounds.min, stored))
    const first = available * ratio
    const second = Math.max(0, available - first)
    if (axis === 'row') {
      place(node.first, x, y, first, h)
      dividers.push({
        split: node,
        axis,
        orientation: 'vertical',
        x: x + first,
        y,
        width: divider,
        height: h,
        available,
        ratio,
        bounds,
      })
      place(node.second, x + first + divider, y, second, h)
      return
    }
    place(node.first, x, y, w, first)
    dividers.push({
      split: node,
      axis,
      orientation: 'horizontal',
      x,
      y: y + first,
      width: w,
      height: divider,
      available,
      ratio,
      bounds,
    })
    place(node.second, x, y + first + divider, w, second)
  }

  place(root, 0, 0, containerWidth, containerHeight)
  return { panes, dividers }
}

function mapHostPane(
  node: HostLayoutNode,
  paneId: string,
  update: (pane: HostPaneNode) => HostPaneNode,
): HostLayoutNode {
  if (node.kind === 'pane') return node.id === paneId ? update(node) : node
  const first = mapHostPane(node.first, paneId, update)
  const second = mapHostPane(node.second, paneId, update)
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

export function updateHostPane(
  node: HostLayoutNode,
  paneId: string,
  update: (pane: HostPaneNode) => HostPaneNode,
): HostLayoutNode {
  return mapHostPane(node, paneId, update)
}

function replaceHostNode(node: HostLayoutNode, paneId: string, replacement: HostLayoutNode): HostLayoutNode {
  if (node.kind === 'pane') return node.id === paneId ? replacement : node
  const first = replaceHostNode(node.first, paneId, replacement)
  const second = replaceHostNode(node.second, paneId, replacement)
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

export function resizeHostSplit(node: HostLayoutNode, splitId: string, ratio: number): HostLayoutNode {
  if (node.kind === 'pane') return node
  if (node.id === splitId) {
    const next = clampHostSplitRatio(ratio)
    return next === node.ratio ? node : { ...node, ratio: next }
  }
  const first = resizeHostSplit(node.first, splitId, ratio)
  const second = resizeHostSplit(node.second, splitId, ratio)
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

function removeHostPaneNode(node: HostLayoutNode, paneId: string): HostLayoutNode | null {
  if (node.kind === 'pane') return node.id === paneId ? null : node
  const first = removeHostPaneNode(node.first, paneId)
  const second = removeHostPaneNode(node.second, paneId)
  if (!first && !second) return null
  if (!first) return second
  if (!second) return first
  if (first === node.first && second === node.second) return node
  return { ...node, first, second }
}

function paneAfterTabRemoval(pane: HostPaneNode, tabId: string): HostPaneNode | null {
  const index = pane.tabs.indexOf(tabId)
  if (index < 0) return pane
  const tabs = pane.tabs.filter((id) => id !== tabId)
  if (!tabs.length) return null
  let activeTabId = pane.activeTabId
  if (activeTabId === tabId || !tabs.includes(activeTabId)) {
    activeTabId = tabs[Math.min(index, tabs.length - 1)] ?? tabs[0] ?? ''
  }
  return { ...pane, tabs, activeTabId }
}

export interface HostTabRemoval {
  root: HostLayoutNode | null
  pane: HostPaneNode | null
}

/** Remove a tab and collapse the pane when it becomes empty. */
export function removeHostTab(root: HostLayoutNode, paneId: string, tabId: string): HostTabRemoval {
  const pane = findHostPane(root, paneId)
  if (!pane) return { root, pane: null }
  const nextPane = paneAfterTabRemoval(pane, tabId)
  if (!nextPane) return { root: removeHostPaneNode(root, paneId), pane: null }
  return { root: updateHostPane(root, paneId, () => nextPane), pane: nextPane }
}

export function axisHostDropZone(zone: Exclude<HostTabDropZone, 'center'>): HostSplitAxis {
  return zone === 'left' || zone === 'right' ? 'row' : 'column'
}

/** Split a pane on the requested edge, placing the new pane before or after it. */
export function splitHostPane(
  root: HostLayoutNode,
  targetPaneId: string,
  zone: Exclude<HostTabDropZone, 'center'>,
  newPane: HostPaneNode,
  splitId: string,
): HostLayoutNode {
  const target = findHostPane(root, targetPaneId)
  if (!target) return root
  const before = zone === 'left' || zone === 'top'
  const split: HostSplitNode = {
    kind: 'split',
    id: splitId,
    axis: axisHostDropZone(zone),
    ratio: 0.5,
    first: before ? newPane : target,
    second: before ? target : newPane,
  }
  return replaceHostNode(root, targetPaneId, split)
}

/** Pick the edge around a pane for a pointer position; the middle merges tabs. */
export function hostTabDropZone(point: HostPoint, rect: HostRect, edgeRatio = 0.25): HostTabDropZone {
  if (rect.width <= 0 || rect.height <= 0) return 'center'
  const x = (point.x - rect.left) / rect.width
  const y = (point.y - rect.top) / rect.height
  if (x < 0 || x > 1 || y < 0 || y > 1) return 'center'
  const distances = { left: x, right: 1 - x, top: y, bottom: 1 - y }
  const nearest = Math.min(distances.left, distances.right, distances.top, distances.bottom)
  if (nearest > edgeRatio) return 'center'
  if (nearest === distances.left) return 'left'
  if (nearest === distances.right) return 'right'
  if (nearest === distances.top) return 'top'
  return 'bottom'
}

/**
 * Small screens stack row splits vertically, so left/right drops preview and
 * create the matching top/bottom split instead of a side-by-side mismatch.
 */
export function responsiveHostDropZone(zone: HostTabDropZone, stacked: boolean): HostTabDropZone {
  if (!stacked) return zone
  if (zone === 'left') return 'top'
  if (zone === 'right') return 'bottom'
  return zone
}

export function canMoveHostTab(
  root: HostLayoutNode,
  tabId: string,
  targetPaneId: string,
  zone: HostTabDropZone,
): boolean {
  const source = findHostPaneForTab(root, tabId)
  const target = findHostPane(root, targetPaneId)
  if (!source || !target) return false
  if (source.id === target.id && (zone === 'center' || source.tabs.length <= 1)) return false
  return true
}

export interface HostTabMoveIds {
  newPaneId: string
  newPaneNumber: number
  splitId: string
}

/**
 * Move a tab to a new pane split from the target edges, or merge it into the
 * target center. Returns null for invalid moves, including splitting a
 * single-tab pane against itself.
 */
export function moveHostTab(
  root: HostLayoutNode,
  tabId: string,
  targetPaneId: string,
  zone: HostTabDropZone,
  ids: HostTabMoveIds,
): HostLayoutNode | null {
  if (!canMoveHostTab(root, tabId, targetPaneId, zone)) return null
  const source = findHostPaneForTab(root, tabId)
  if (!source) return null
  const detached = removeHostTab(root, source.id, tabId)
  if (!detached.root) return null
  if (zone === 'center') {
    if (!findHostPane(detached.root, targetPaneId)) return null
    return updateHostPane(detached.root, targetPaneId, (pane) => ({
      ...pane,
      tabs: [...pane.tabs, tabId],
      activeTabId: tabId,
    }))
  }
  const newPane = createHostPane(ids.newPaneId, ids.newPaneNumber, [tabId], tabId)
  return splitHostPane(detached.root, targetPaneId, zone, newPane, ids.splitId)
}
