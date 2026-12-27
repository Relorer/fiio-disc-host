export interface IdleTimers {
  wifi: number
  off: number
}
export function validTimers({ wifi, off }: IdleTimers) {
  return [wifi, off].every((n) => Number.isInteger(n) && n >= 0 && n <= 1440) && (!wifi || !off || wifi < off)
}
export async function idleTimers(save?: IdleTimers) {
  const response = await fetch(
    '/api/power',
    save ? { method: 'PUT', headers: { 'X-Idle-Minutes': [save.wifi, save.off].join(',') } } : { cache: 'no-store' },
  )
  if (!response.ok) throw new Error('power')
  const timers = (await response.json()) as IdleTimers
  if (!validTimers(timers)) throw new Error('timers')
  return timers
}
