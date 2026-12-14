/**
 * 宿主半边的最小验证：不起 DSH，用假的 logger/effect/connection/workspaceRegistry
 * 把 apply() 跑起来，再像页面那样调它注册的五个路由。
 *
 * 覆盖：默认时长、时长改动的夹紧与落盘、勾选/心跳/取消、参数校验、到期扫描（含 stopActivity）、
 * 归档失败三次后放弃、重启后读回。
 *
 * 运行：node test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-temp-archive-test-'))

const realNow = Date.now
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
let tick
globalThis.setInterval = (callback) => {
  tick = callback
  return 0
}
globalThis.clearInterval = () => {}

const { apply, expiresAt } = await import('./index.js')

const HOUR = 3600_000
const flush = async (rounds = 30) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

const archived = []
let failing = false

function boot() {
  const routes = new Map()
  const listens = []
  const ctx = {
    /* 真实契约：ctx.logger() 返回带级别方法的对象，不是可调用函数（0.3.0 起） */
    logger: () => ({ info() {}, warn() {}, error() {} }),
    effect: (fn) => fn(),
    on: (name, handler) => listens.push([name, handler]),
    connection: {
      fetch: {
        register: (route) => {
          routes.set(`${route.methods.join(',')} ${route.path}`, route)
          return () => Promise.resolve()
        },
      },
    },
    workspaceRegistry: {
      archiveSession: async (sessionId, options) => {
        if (failing) throw new Error('host refused')
        archived.push([sessionId, options])
      },
    },
  }
  apply(ctx)
  return { routes, listens }
}

async function call(routes, key, body, search = '') {
  const route = routes.get(key)
  assert.ok(route, `route ${key} registered`)
  const request = new Request(`http://127.0.0.1/api${search}`, {
    method: route.methods[0],
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  })
  const response = await route.fetch(request)
  return { status: response.status, body: await response.json() }
}

const readState = (routes, sessionId) =>
  call(routes, 'GET /api/dsh-temp-archive/state', undefined, `?sessionId=${encodeURIComponent(sessionId)}`)
const setHours = (routes, hours) => call(routes, 'POST /api/dsh-temp-archive/hours', { hours })

assert.equal(expiresAt({ lastSeenAt: 0 }, 24), 24 * HOUR)
assert.equal(expiresAt({ lastSeenAt: 0 }, 900), 720 * HOUR, 'clamped instead of trusting the caller')

const { routes, listens } = boot()
await flush()

// ---- 默认时长就是 24 小时 ----
let state = await readState(routes, 's1')
assert.equal(state.body.temporary, false)
assert.equal(state.body.hours, 24)

// ---- 改时长：夹紧、落盘、400 ----
assert.equal((await setHours(routes, 900)).body.hours, 720)
assert.equal((await setHours(routes, 0)).body.hours, 1)
assert.equal((await call(routes, 'POST /api/dsh-temp-archive/hours', {})).status, 400)
assert.equal((await setHours(routes, 3)).body.hours, 3)
assert.equal((await readState(routes, 's1')).body.hours, 3)

// ---- 勾选 / 心跳 / 取消 ----
state = await call(routes, 'POST /api/dsh-temp-archive/mark', { sessionId: 's1' })
assert.equal(state.body.temporary, true)
assert.equal(state.body.hours, 3)
assert.ok(state.body.expiresAt > realNow())

assert.equal((await call(routes, 'POST /api/dsh-temp-archive/mark', { sessionId: '../bad id' })).status, 400)
assert.equal((await call(routes, 'POST /api/dsh-temp-archive/touch', {})).status, 400)

const firstSeen = state.body.lastSeenAt
state = await call(routes, 'POST /api/dsh-temp-archive/touch', { sessionId: 's1' })
assert.equal(state.body.temporary, true)
assert.ok(state.body.lastSeenAt >= firstSeen, 'touch refreshes the last-seen stamp')

state = await call(routes, 'POST /api/dsh-temp-archive/clear', { sessionId: 's1' })
assert.equal(state.body.temporary, false)

// 宿主活动事件也算在场
await call(routes, 'POST /api/dsh-temp-archive/mark', { sessionId: 's1' })
assert.equal(listens.length, 1)
assert.equal(listens[0][0], 'api-session/activity')
await call(routes, 'POST /api/dsh-temp-archive/clear', { sessionId: 's1' })

// ---- 归档失败三次后放弃 ----
await setHours(routes, 1)
const now = realNow()
await call(routes, 'POST /api/dsh-temp-archive/mark', { sessionId: 'stubborn' })
Date.now = () => now + 10 * HOUR
failing = true
for (let index = 0; index < 3; index += 1) {
  await tick()
  await flush()
}
assert.equal((await readState(routes, 'stubborn')).body.temporary, false, 'dropped after three failures')
assert.deepEqual(archived, [])

// ---- 到期扫描只归档到期的那一个 ----
failing = false
await setHours(routes, 3)
Date.now = () => now + 10 * HOUR
await call(routes, 'POST /api/dsh-temp-archive/mark', { sessionId: 'due' })
Date.now = () => now + 14 * HOUR
await call(routes, 'POST /api/dsh-temp-archive/mark', { sessionId: 'fresh' })
await tick()
await flush()

assert.deepEqual(archived, [['due', { stopActivity: true }]])
assert.equal((await readState(routes, 'due')).body.temporary, false, 'archived entry dropped')
assert.equal((await readState(routes, 'fresh')).body.temporary, true, 'fresh entry kept')

// ---- 状态落盘 ----
await new Promise((resolve) => setTimeout(resolve, 400))
const file = join(process.env.DSH_HOME, 'plugin-data', 'dsh-temp-archive', 'sessions.json')
const saved = JSON.parse(await readFile(file, 'utf8'))
assert.equal(saved.version, 2)
assert.equal(saved.hours, 3, 'the chosen hours survive a restart')
assert.deepEqual(Object.keys(saved.sessions), ['fresh'])
assert.equal(saved.sessions.fresh.hours, undefined, 'hours are global, not copied per conversation')

// ---- 重启后读回 ----
Date.now = realNow
const reopened = boot()
await new Promise((resolve) => setTimeout(resolve, 300))
await flush()
state = await readState(reopened.routes, 'fresh')
assert.equal(state.body.temporary, true, 'reloaded from disk')
assert.equal(state.body.hours, 3, 'reloaded hours')

globalThis.setInterval = realSetInterval
globalThis.clearInterval = realClearInterval
console.log('ok: host half verified')
