/**
 * 临时对话自动归档 — Host 半边。
 *
 * 一个会话被勾成「临时对话」后，插件记住它最后一次有人在场的时间：勾选时、用户发消息时、
 * 以及网页半边每 60 秒的心跳和离开时各更新一次。每分钟扫一遍，超过设定小时数还留在
 * 临时列表里的会话直接归档——先停掉可能仍在跑的回合（stopActivity），再进归档区，
 * 之后随时可以手动取消归档。
 *
 * 为什么不用 sessionStatus 的 read 状态：它只有回合号，没有时间戳，算不出「多久没人看」。
 * 为什么不写进会话元数据：宿主没给插件写会话自定义字段的入口，插件自己的小状态文件
 * 是改动最小的做法，归档后靠会话 id 清理即可。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-temp-archive'
export const inject = ['connection', 'workspaceRegistry']

const HOUR = 60 * 60 * 1000
const MIN_HOURS = 1
const MAX_HOURS = 720
/** 没有人改过时的时长。时长只存在插件自己的状态文件里，不声明 Config——本机的设置表单不投影它。 */
const DEFAULT_HOURS = 24
/** 会话到期后最多尝试归档几次；宿主一直拒绝时放弃，免得每轮都撞同一堵墙。 */
const MAX_FAILURES = 3
/** 一分钟一扫，和心跳同频，精度够用。 */
const SWEEP_MS = 60 * 1000
const MAX_BODY = 8 * 1024
const MAX_ID = 200

const STATE_PATH = '/api/dsh-temp-archive/state'
const MARK_PATH = '/api/dsh-temp-archive/mark'
const CLEAR_PATH = '/api/dsh-temp-archive/clear'
const TOUCH_PATH = '/api/dsh-temp-archive/touch'
const HOURS_PATH = '/api/dsh-temp-archive/hours'

function stateFile() {
  const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || homedir(), '.dsh')
  return join(home, 'plugin-data', name, 'sessions.json')
}

function clampHours(value) {
  const hours = Number(value)
  if (!Number.isFinite(hours)) return DEFAULT_HOURS
  return Math.min(MAX_HOURS, Math.max(MIN_HOURS, Math.round(hours)))
}

/** 到期时刻：最后一次在场时间 + 当前设定的时长。改时长对已经勾上的会话同样有效。 */
export function expiresAt(mark, hours = DEFAULT_HOURS) {
  return mark.lastSeenAt + clampHours(hours) * HOUR
}

export function apply(ctx) {
  let log = () => {}
  try {
    const logger = ctx.logger('dsh-temp-archive')
    if (typeof logger === 'function') {
      log = logger
    } else if (logger && typeof logger.info === 'function') {
      /* 0.3.0 起 logger 返回带级别方法的对象，不再是一个可直接调用的函数 */
      log = (level, ...args) => {
        const fn = typeof logger[level] === 'function' ? logger[level] : logger.info
        fn.apply(logger, args)
      }
    }
  } catch {
    /* 没有 logger 也能跑，日志不是功能 */
  }

  const registry = ctx.workspaceRegistry
  const file = stateFile()
  let hours = DEFAULT_HOURS
  /** sessionId -> { markedAt, lastSeenAt, failures } */
  const sessions = new Map()
  let ready = false
  let sweeping = false
  let queue = Promise.resolve()

  const persist = () => {
    const snapshot = JSON.stringify({ version: 2, hours, sessions: Object.fromEntries(sessions) }, null, 2)
    queue = queue
      .then(async () => {
        await mkdir(dirname(file), { recursive: true })
        const temp = `${file}.tmp`
        await writeFile(temp, snapshot, 'utf8')
        await rename(temp, file)
      })
      .catch((error) => log('warn', 'state write failed', String(error)))
    return queue
  }

  const load = async () => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      if (parsed && typeof parsed === 'object') hours = clampHours(parsed.hours ?? hours)
      const entries = parsed && typeof parsed === 'object' && parsed.sessions
      if (entries && typeof entries === 'object') {
        for (const [id, value] of Object.entries(entries)) {
          if (!value || typeof value !== 'object') continue
          const lastSeenAt = Number(value.lastSeenAt)
          if (!Number.isFinite(lastSeenAt)) continue
          sessions.set(id, {
            markedAt: Number.isFinite(Number(value.markedAt)) ? Number(value.markedAt) : lastSeenAt,
            lastSeenAt,
            failures: Number(value.failures) || 0,
          })
        }
      }
    } catch {
      /* 第一次启动文件不存在，本来就是空的 */
    }
    ready = true
    await sweep()
  }

  const snapshotOf = (sessionId) => {
    const mark = sessions.get(sessionId)
    if (!mark) {
      return { ok: true, hours, temporary: false }
    }
    const deadline = expiresAt(mark, hours)
    return {
      ok: true,
      hours,
      temporary: true,
      markedAt: mark.markedAt,
      lastSeenAt: mark.lastSeenAt,
      expiresAt: deadline,
      remainingMs: Math.max(0, deadline - Date.now()),
    }
  }

  const mark = (sessionId) => {
    const now = Date.now()
    sessions.set(sessionId, { markedAt: now, lastSeenAt: now, failures: 0 })
    void persist()
    return snapshotOf(sessionId)
  }

  const setHours = (value) => {
    hours = clampHours(value)
    void persist()
    return { ok: true, hours }
  }

  const clear = (sessionId) => {
    sessions.delete(sessionId)
    void persist()
    return snapshotOf(sessionId)
  }

  /** 心跳与发消息都只更新在场时间，不重置「勾选时刻」。 */
  const touch = (sessionId, at = Date.now()) => {
    const mark_ = sessions.get(sessionId)
    if (!mark_) return
    if (at > mark_.lastSeenAt) {
      mark_.lastSeenAt = at
      void persist()
    }
  }

  const sweep = async () => {
    if (!ready || sweeping) return
    sweeping = true
    const now = Date.now()
    let changed = false
    try {
      for (const [sessionId, mark_] of [...sessions]) {
        if (now < expiresAt(mark_, hours)) continue
        try {
          await registry.archiveSession(sessionId, { stopActivity: true })
          sessions.delete(sessionId)
          changed = true
          log('info', 'archived temporary conversation', sessionId)
        } catch (error) {
          mark_.failures += 1
          if (mark_.failures >= MAX_FAILURES) {
            sessions.delete(sessionId)
            changed = true
            log('warn', 'dropping temporary conversation that cannot be archived', sessionId, String(error))
          } else {
            log('warn', 'archive failed, will retry', sessionId, String(error))
          }
        }
      }
    } finally {
      sweeping = false
      if (changed) void persist()
    }
  }

  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })

  const readJson = async (request) => {
    const text = await request.text()
    if (text.length > MAX_BODY) throw new Error('body too large')
    if (text.trim() === '') return {}
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid body')
    return value
  }

  const sessionIdOf = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID) return null
    return /^[\w.:-]+$/.test(value) ? value : null
  }

  const handleState = async (request) => {
    const url = new URL(request.url)
    const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
    if (!sessionId) return json({ ok: false, error: 'sessionId required' }, 400)
    return json(snapshotOf(sessionId))
  }

  const handleMutation = (action) => async (request) => {
    let body
    try {
      body = await readJson(request)
    } catch (error) {
      return json({ ok: false, error: String(error && error.message ? error.message : error) }, 400)
    }
    const sessionId = sessionIdOf(body.sessionId)
    if (!sessionId) return json({ ok: false, error: 'sessionId required' }, 400)
    try {
      if (action === 'mark') return json(mark(sessionId))
      if (action === 'clear') return json(clear(sessionId))
      touch(sessionId)
      return json(snapshotOf(sessionId))
    } catch (error) {
      log('warn', `${action} failed`, String(error))
      return json({ ok: false, error: 'state unavailable' }, 500)
    }
  }

  const route = (path, methods, fetch) => {
    try {
      ctx.effect(() => ctx.connection.fetch.register({ path, methods, requestBody: 'buffered', fetch }))
    } catch (error) {
      log('warn', 'route registration failed', path, String(error))
    }
  }

  const handleHours = async (request) => {
    let body
    try {
      body = await readJson(request)
    } catch (error) {
      return json({ ok: false, error: String(error && error.message ? error.message : error) }, 400)
    }
    if (body.hours === undefined) return json({ ok: false, error: 'hours required' }, 400)
    return json(setHours(body.hours))
  }

  route(STATE_PATH, ['GET'], handleState)
  route(MARK_PATH, ['POST'], handleMutation('mark'))
  route(CLEAR_PATH, ['POST'], handleMutation('clear'))
  route(TOUCH_PATH, ['POST'], handleMutation('touch'))
  route(HOURS_PATH, ['POST'], handleHours)

  ctx.effect(() => {
    const id = setInterval(() => {
      void sweep()
    }, SWEEP_MS)
    return () => clearInterval(id)
  })

  ctx.on('api-session/activity', (sessionId) => {
    touch(sessionId)
  })

  void load()
}
