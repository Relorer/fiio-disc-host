/**
 * Shared test module: starts an isolated mock gateway per Playwright worker on
 * an ephemeral port and points the built-in baseURL fixture at it. With
 * E2E_BASE_URL the external gateway is used as is and no mock is started.
 */
import { fork, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test as base, expect } from '@playwright/test'

const external = process.env.E2E_BASE_URL
const GATEWAY = fileURLToPath(new URL('./mock-gateway.mjs', import.meta.url))
const WEBAPP = fileURLToPath(new URL('../..', import.meta.url))
const START_TIMEOUT = 15_000

interface GatewayMessage {
  type: 'listening'
  port: number
  url: string
}

const isGatewayMessage = (value: unknown): value is GatewayMessage =>
  typeof value === 'object' &&
  value !== null &&
  'type' in value &&
  value.type === 'listening' &&
  'url' in value &&
  typeof value.url === 'string'

interface Gateway {
  url: string
  child: ChildProcess
  exit: Promise<void>
}

async function waitForHealth(url: string, deadline: number, exited: () => string | null): Promise<void> {
  let last = 'no response'
  while (Date.now() < deadline) {
    const stopped = exited()
    if (stopped) throw new Error(stopped)
    try {
      const remaining = Math.max(1, deadline - Date.now())
      const response = await fetch(`${url}/api/health`, {
        signal: AbortSignal.timeout(Math.min(1000, remaining)),
      })
      if (response.ok) {
        await response.text()
        return
      }
      last = `HTTP ${response.status}`
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await delay(50)
  }
  throw new Error(`mock gateway at ${url} did not answer /api/health within ${START_TIMEOUT} ms (${last})`)
}

function waitTimeout(ms: number): { promise: Promise<'timeout'>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined
  const promise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  return { promise, cancel: () => clearTimeout(timer) }
}

async function stopGateway(child: ChildProcess, exit: Promise<void>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await exit
    return
  }
  child.kill()
  const grace = waitTimeout(5000)
  if ((await Promise.race([exit.then(() => 'exited' as const), grace.promise])) === 'timeout') {
    child.kill('SIGKILL')
    await exit
  }
  grace.cancel()
}

async function startGateway(): Promise<Gateway> {
  const child = fork(GATEWAY, [], {
    cwd: WEBAPP,
    env: { ...process.env, MOCK_GATEWAY_PORT: '0', MOCK_GATEWAY_SERIAL: '00000000000000' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  let exitMessage: string | null = null
  const exit = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exitMessage = `mock gateway exited before ready (code ${String(code)}, signal ${String(signal)})`
      resolve()
    })
  })
  const exited = () => exitMessage
  const deadline = Date.now() + START_TIMEOUT
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          finish()
          reject(new Error(`mock gateway did not report its URL within ${START_TIMEOUT} ms`))
        },
        Math.max(1, deadline - Date.now()),
      )
      const finish = () => {
        clearTimeout(timer)
        child.off('message', onMessage)
        child.off('error', onError)
        child.off('exit', onExit)
      }
      const onMessage = (message: unknown) => {
        if (!isGatewayMessage(message)) return
        finish()
        resolve(message.url)
      }
      const onError = (error: Error) => {
        finish()
        reject(error)
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        finish()
        reject(new Error(`mock gateway exited before ready (code ${String(code)}, signal ${String(signal)})`))
      }
      child.on('message', onMessage)
      child.once('error', onError)
      child.once('exit', onExit)
    })
    await waitForHealth(url, deadline, exited)
    return { url, child, exit }
  } catch (error) {
    await stopGateway(child, exit)
    throw error
  }
}

type NoTestFixtures = object

export const test = base.extend<NoTestFixtures, { mockGatewayUrl: string }>({
  mockGatewayUrl: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      if (external) {
        await use(external)
        return
      }
      const gateway = await startGateway()
      try {
        await use(gateway.url)
      } finally {
        await stopGateway(gateway.child, gateway.exit)
      }
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ mockGatewayUrl }, use) => {
    await use(mockGatewayUrl)
  },
})

export { expect }
