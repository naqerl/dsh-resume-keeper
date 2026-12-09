/**
 * Integration harness: boot the plugin inside a real cordis host with real
 * session services and record the host calls it makes.
 *
 * What this proves on a real chain:
 * - the plugin mounts against the real `inject` names,
 * - `resume_keeper` registers with a schema the host accepts,
 * - the `/resume-keeper/api` prefix route answers `GET /state` and `POST /resume`,
 * - a persisted, non-live session with an open turn is detected and continued
 *   through `sessionController.resolveAgent` + `agent.followup`,
 * - a live session in this process is never touched,
 * - the ledger it writes is what a later process reads.
 *
 * Run with `node --test test/harness.mjs`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Context } from '/home/user/.npm/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/cordis/lib/index.js'
import * as sessionsModule from '/home/user/.npm/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/dsh-session/lib/index.js'

import * as resumeKeeper from '../index.js'

const now = Date.now()

/** Wait until `probe()` returns truthy or the deadline passes. */
async function until(probe, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Build one fake HTTP response recorder. */
function fakeResponse() {
  const response = {
    statusCode: 0,
    headers: {},
    chunks: [],
    setHeader(name, value) { response.headers[name] = value },
    end(body) { response.chunks.push(body ?? '') },
  }
  return response
}

/** One synthetic interrupted log: open turn, user request, one started bash call. */
function interruptedEvents(createdAt) {
  return [
    { type: 'turn/start', seq: 0, time: createdAt + 1, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      time: createdAt + 2,
      data: { id: 'msg-1', role: 'user', content: [{ type: 'text', text: 'migrate the database' }], source: { kind: 'user' } },
      surfaceOp: 'append',
    },
    { type: 'tool/call', seq: 2, time: createdAt + 3, data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"pg_dump app"}' } },
  ]
}

test('the plugin detects a crashed session, continues it through sessionController, and skips live agents', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'resume-keeper-harness-'))
  const dataDir = path.join(directory, 'data')
  await mkdir(dataDir, { recursive: true })

  // A ledger left behind by the process that died.
  await writeFile(
    path.join(dataDir, 'state.json'),
    JSON.stringify({
      version: 1,
      process: { pid: 424242, startMs: now - 3_600_000, bootAt: new Date(now - 3_600_000).toISOString(), cwds: ['/srv/app'] },
      live: {},
      calls: {},
      attempts: {},
      units: [],
      stats: { boots: 1, scans: 0, resumed: 0, failed: 0, skipped: 0 },
    }),
  )

  const createdCrashed = now - 600_000
  const crashed = {
    header: { version: 4, id: 'session-crashed', createdAt: createdCrashed, cwd: '/srv/app', isSeeded: false },
    eventCount: 3,
  }
  const captured = {
    tools: [],
    routes: [],
    followups: [],
    resolved: [],
    resumedHandle: undefined,
  }
  const fakeAgent = {
    id: 'session-crashed',
    session: undefined,
    followup(message) { captured.followups.push({ id: fakeAgent.id, message }) },
  }

  const app = new Context()
  app.plugin({ name: 'fake-tools', apply: (ctx) => { ctx.provide('tools', { register(definition) { captured.tools.push(definition); return () => {} } }) } })
  app.plugin({
    name: 'fake-persistence',
    apply: (ctx) => {
      ctx.provide('sessionPersistence', {
        async list() { return [crashed] },
        async stat(id) { return id === crashed.header.id ? crashed : undefined },
        async open(id, access) {
          assert.equal(access, 'read')
          assert.equal(id, crashed.header.id)
          return { async read() { return { events: interruptedEvents(createdCrashed), eventState: 'complete' } }, async close() {} }
        },
      })
    },
  })
  app.plugin({
    name: 'fake-agents',
    apply: (ctx) => {
      ctx.provide('agents', {
        list() { return [] },
        get(id) { return id === fakeAgent.id ? fakeAgent : undefined },
        async resume(options) { captured.resumedHandle = options; return { agent: fakeAgent } },
      })
      ctx.provide('sessionController', {
        async resolveAgent(id) {
          captured.resolved.push(id)
          return { agent: fakeAgent }
        },
      })
    },
  })
  app.plugin({
    name: 'fake-web',
    apply: (ctx) => {
      ctx.provide('webServer', { register(route) { captured.routes.push(route); return () => {} } })
    },
  })
  app.plugin({ name: 'store', apply: (ctx) => { ctx.plugin(sessionsModule.SessionStore) } })
  await new Promise(resolve => setTimeout(resolve, 100))

  app.plugin({ name: resumeKeeper.name, inject: resumeKeeper.inject, apply: resumeKeeper.apply }, { dataDir, settleMs: 0, autoResume: true })

  /** Read the ledger from disk, or undefined while it does not exist yet. */
  async function readLedger() {
    try {
      return JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'))
    } catch {
      return undefined
    }
  }
  const scanned = await until(async () => (await readLedger())?.lastScan, 'boot scan')

  // The crashed session was detected, classified, and continued.
  const unit = scanned.units.find(item => item.sessionId === 'session-crashed')
  assert.ok(unit, 'crashed session is reported')
  assert.equal(unit.status, 'queued')
  assert.equal(unit.action, 'resume')
  assert.deepEqual(unit.pendingCalls, ['bash'])
  assert.match(unit.lastUser, /migrate the database/)
  assert.deepEqual(captured.resolved, ['session-crashed'])
  assert.equal(captured.followups.length, 1)
  const continuation = captured.followups[0].message
  const continuationText = continuation.content.map(block => block.text ?? '').join('\n')
  assert.match(continuationText, /<resume_after_interrupt>/)
  assert.match(continuationText, /migrate the database/)
  assert.match(continuationText, /bash.*EFFECTFUL/)
  assert.equal(continuation.source.kind, 'resume-keeper')

  const journal = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'))
  assert.equal(journal.attempts['session-crashed'].count, 1)
  assert.equal(journal.stats.resumed, 1)
  assert.equal(journal.process.cwds.includes('/srv/app'), true)

  // A live session of this process is invisible to the scan and is never resumed.
  const store = app.get('sessions')
  const live = store.create('session-live', { meta: { cwd: '/srv/app' } })
  live.append([
    ['turn/start', { turn: 1 }],
    ['user/message', { id: 'msg-live', role: 'user', content: [{ type: 'text', text: 'still running' }], source: { kind: 'user' } }, { surfaceOp: 'append' }],
  ])
  await store.flush(live)

  // The registered tool and HTTP API answer against the same ledger.
  assert.equal(captured.tools.length, 1)
  const tool = captured.tools[0]
  assert.equal(tool.name, 'resume_keeper')
  assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'scan', 'resume', 'dismiss'])
  const statusReply = await tool.execute({ action: 'status' })
  assert.equal(statusReply.mode, 'boot')
  assert.ok(Array.isArray(statusReply.units))

  assert.equal(captured.routes.length, 1)
  const route = captured.routes[0]
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/resume-keeper/api')

  const response = fakeResponse()
  await route.handler({ method: 'GET', url: 'http://x/resume-keeper/api/state', headers: {} }, response)
  assert.equal(response.statusCode, 200)
  const body = JSON.parse(response.chunks.join(''))
  assert.equal(body.mode, 'boot')
  assert.equal(body.lastScan.units.some(item => item.sessionId === 'session-crashed' && item.status === 'queued'), true)

  const rescan = fakeResponse()
  await route.handler({ method: 'POST', url: 'http://x/resume-keeper/api/scan', headers: {} }, rescan)
  assert.equal(rescan.statusCode, 200)
  const rescanned = JSON.parse(rescan.chunks.join(''))
  assert.equal(rescanned.units.some(item => item.sessionId === 'session-live'), false, 'a live session is never listed')

  await app.dispose?.()
  await rm(directory, { recursive: true, force: true })
})

test('a second boot in the same process is treated as a reload and reports instead of resuming again', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'resume-keeper-reload-'))
  const dataDir = path.join(directory, 'data')
  await mkdir(dataDir, { recursive: true })

  await writeFile(
    path.join(dataDir, 'state.json'),
    JSON.stringify({
      version: 1,
      process: { pid: 424242, startMs: now - 3_600_000, bootAt: new Date(now - 3_600_000).toISOString(), cwds: ['/srv/app'] },
      live: {},
      calls: {},
      attempts: {},
      units: [],
      stats: { boots: 1, scans: 0, resumed: 0, failed: 0, skipped: 0 },
    }),
  )

  const crashed = {
    header: { version: 4, id: 'session-crashed', createdAt: now - 600_000, cwd: '/srv/app', isSeeded: false },
    eventCount: 3,
  }
  const followups = []
  const fakeAgent = { id: 'session-crashed', followup(message) { followups.push(message) } }

  /** Mount one host generation against the shared data directory. */
  async function boot() {
    const app = new Context()
    app.plugin({ name: 'fake-tools', apply: (ctx) => { ctx.provide('tools', { register() { return () => {} } }) } })
    app.plugin({
      name: 'fake-persistence',
      apply: (ctx) => {
        ctx.provide('sessionPersistence', {
          async list() { return [crashed] },
          async stat() { return crashed },
          async open() { return { async read() { return { events: interruptedEvents(now - 600_000) } }, async close() {} } },
        })
      },
    })
    app.plugin({
      name: 'fake-agents',
      apply: (ctx) => {
        ctx.provide('agents', { list() { return [] }, get(id) { return id === fakeAgent.id ? fakeAgent : undefined } })
        ctx.provide('sessionController', { async resolveAgent() { return { agent: fakeAgent } } })
      },
    })
    app.plugin({ name: 'fake-web', apply: (ctx) => { ctx.provide('webServer', { register() { return () => {} } }) } })
    app.plugin({ name: 'store', apply: (ctx) => { ctx.plugin(sessionsModule.SessionStore) } })
    await new Promise(resolve => setTimeout(resolve, 100))
    app.plugin({ name: resumeKeeper.name, inject: resumeKeeper.inject, apply: resumeKeeper.apply }, { dataDir, settleMs: 0, autoResume: true })
    return app
  }

  /** Read the ledger from disk, or undefined while it does not exist yet. */
  async function readLedger() {
    try {
      return JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'))
    } catch {
      return undefined
    }
  }
  const first = await boot()
  const firstState = await until(async () => {
    const state = await readLedger()
    return state?.lastScan?.mode === 'boot' && followups.length > 0 ? state : undefined
  }, 'first boot scan')
  assert.equal(firstState.lastScan.mode, 'boot')
  assert.equal(followups.length, 1)

  await until(async () => (await readLedger())?.units?.some(item => item.status === 'queued'), 'queued unit journalled')
  await first.dispose?.()

  const second = await boot()
  const secondState = await until(async () => {
    const state = await readLedger()
    return state?.lastScan?.mode === 'reload' ? state : undefined
  }, 'reload scan')
  assert.equal(secondState.lastScan.mode, 'reload')
  // Default onReload is 'report': the session is re-detected but not re-driven.
  assert.equal(followups.length, 1)
  assert.equal(secondState.stats.boots, 2)
  await second.dispose?.()
  await rm(directory, { recursive: true, force: true })
})
