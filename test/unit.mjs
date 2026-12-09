/**
 * Unit tests for the pure parts of resume-keeper: tail analysis, the decision
 * table, the continuation prompt, the ledger, and the resume-detection guards.
 *
 * These tests use synthetic `SessionEvent` arrays on purpose. The host's
 * persistence layer validates the v4 lifecycle when it re-reads a log, so a
 * hand-built fixture can never stand in for a real interrupted session; real
 * logs are exercised live against `~/.dsh/sessions` instead (see README).
 *
 * Run with `node --test test/`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { analyzeTail, decide, resumePrompt } from '../index.js'

const now = 1_796_000_000_000

/** Build one synthetic session event. */
function event(type, data, time = now, extra) {
  return { type, seq: 0, time, data, ...extra }
}

/** Build a config with the fields `decide` reads. */
function config(overrides = {}) {
  return { maxAgeHours: 72, maxAttempts: 3, resumeChildren: false, reportUserAborted: true, ...overrides }
}

test('analyzeTail: an open turn with one started tool call is a crash candidate', () => {
  const analysis = analyzeTail([
    event('turn/start', { turn: 1 }),
    event('user/message', { role: 'user', content: [{ type: 'text', text: 'migrate the DB' }], source: { kind: 'user' } }),
    event('step/start', { turn: 1, step: 1 }),
    event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"pg_dump app > /tmp/dump.sql"}' }),
  ])
  assert.equal(analysis.open, true)
  assert.equal(analysis.turns, 1)
  assert.equal(analysis.lastTurn, 1)
  assert.equal(analysis.pending.length, 1)
  assert.equal(analysis.pending[0].name, 'bash')
  assert.equal(analysis.lastUser.text, 'migrate the DB')
  assert.equal(analysis.endReason, undefined)
  assert.equal(analysis.resumeMarker, false)
})

test('analyzeTail: a completed tool call leaves nothing pending', () => {
  const analysis = analyzeTail([
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' }),
    event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'c1' } }),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ])
  assert.equal(analysis.open, false)
  assert.deepEqual(analysis.pending, [])
  assert.equal(analysis.endReason, 'completed')
})

test('analyzeTail: crash-closed turns and system aborts are recognised', () => {
  const interrupted = analyzeTail([event('turn/start', { turn: 2 }), event('turn/end', { turn: 2, reason: { kind: 'interrupted' } })])
  assert.equal(interrupted.endReason, 'interrupted')
  const disposed = analyzeTail([
    event('turn/start', { turn: 3 }),
    event('turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'disposed' } } }),
  ])
  assert.equal(disposed.endCause, 'disposed')
})

test('analyzeTail: a resume-keeper continuation message is marked', () => {
  const analysis = analyzeTail([
    event('turn/start', { turn: 1 }),
    event('user/message', { role: 'user', content: [{ type: 'text', text: '<resume_after_interrupt>…' }], source: { kind: 'resume-keeper' } }),
  ])
  assert.equal(analysis.resumeMarker, true)
})

test('decide: live agents and empty sessions are never touched', () => {
  const analysis = analyzeTail([event('turn/start', { turn: 1 })])
  assert.equal(decide({ analysis, cfg: config(), now, live: true, attempts: { count: 0 }, child: false }).action, 'skip')
  const empty = analyzeTail([])
  assert.equal(decide({ analysis: empty, cfg: config(), now, live: false, attempts: { count: 0 }, child: false }).action, 'skip')
})

test('decide: an open turn resumes', () => {
  const analysis = analyzeTail([event('turn/start', { turn: 1 }), event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' })])
  const decision = decide({ analysis, cfg: config(), now, live: false, attempts: { count: 0 }, child: false })
  assert.equal(decision.action, 'resume')
  assert.match(decision.reason, /never ended/)
})

test('decide: crash-closed and shutdown-aborted turns resume; human stops and errors do not', () => {
  const base = (reason) => analyzeTail([event('turn/start', { turn: 1 }), event('turn/end', { turn: 1, reason })])
  const run = (reason, cfg = config()) => decide({ analysis: base(reason), cfg, now, live: false, attempts: { count: 0 }, child: false })

  assert.equal(run({ kind: 'interrupted' }).action, 'resume')
  assert.equal(run({ kind: 'aborted', reason: { kind: 'disposed' } }).action, 'resume')
  assert.equal(run({ kind: 'aborted', reason: { kind: 'hook', reason: 'x' } }).action, 'resume')
  assert.equal(run({ kind: 'aborted', reason: { kind: 'legacy' } }).action, 'resume')
  assert.equal(run({ kind: 'aborted', reason: { kind: 'user' } }).action, 'report')
  assert.equal(run({ kind: 'aborted', reason: { kind: 'user' } }, config({ reportUserAborted: false })).action, 'skip')
  assert.equal(run({ kind: 'aborted', reason: { kind: 'parent' } }).action, 'report')
  assert.equal(run({ kind: 'error', error: { message: 'boom' } }).action, 'report')
  assert.equal(run({ kind: 'blocked' }).action, 'report')
  assert.equal(run({ kind: 'max-tokens' }).action, 'report')
  assert.equal(run({ kind: 'completed' }).action, 'skip')
})

test('decide: stale, capped, and child sessions are left alone', () => {
  const analysis = analyzeTail([event('turn/start', { turn: 1 })])
  const stale = decide({ analysis, cfg: config({ maxAgeHours: 1 }), now: now + 2 * 3600_000, live: false, attempts: { count: 0 }, child: false })
  assert.equal(stale.status, 'stale')
  const capped = decide({ analysis, cfg: config({ maxAttempts: 2 }), now, live: false, attempts: { count: 2 }, child: false })
  assert.equal(capped.status, 'capped')
  const child = decide({ analysis, cfg: config(), now, live: false, attempts: { count: 0 }, child: true })
  assert.equal(child.action, 'report')
  const childAllowed = decide({ analysis, cfg: config({ resumeChildren: true }), now, live: false, attempts: { count: 0 }, child: true })
  assert.equal(childAllowed.action, 'resume')
})

test('resumePrompt: states the last request, flags effectful calls, and forbids blind repeats', () => {
  const analysis = analyzeTail([
    event('turn/start', { turn: 1 }),
    event('user/message', { role: 'user', content: [{ type: 'text', text: 'deploy v2' }], source: { kind: 'user' } }),
    event('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'starting the deploy' }] } }),
    event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"deploy --prod"}' }),
    event('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'read', arguments: '{"file_path":"/tmp/x"}' }),
  ])
  const text = resumePrompt({ analysis, sessionId: 'session-x', cwd: '/srv/app', effectful: name => ['bash', 'write', 'edit'].includes(name) })
  assert.match(text, /<resume_after_interrupt>/)
  assert.match(text, /last human request: "deploy v2"/)
  assert.match(text, /bash.*EFFECTFUL/)
  assert.match(text, /read\(\{"file_path":"\/tmp\/x"\}\)\n/)
  assert.match(text, /never blindly repeat/)
  assert.match(text, /starting the deploy/)
})

test('ledger: mutations are durable, serialized, and atomic across reloads', async () => {
  const { __test } = await import('../index.js')
  const directory = await mkdtemp(path.join(tmpdir(), 'resume-keeper-'))
  const file = path.join(directory, 'state.json')
  const ledger = new __test.Ledger(file)
  await ledger.load()

  await Promise.all([
    ledger.update(state => { state.units.unshift({ sessionId: 's1', status: 'resumed', attempts: 1 }) }),
    ledger.update(state => { state.units.unshift({ sessionId: 's2', status: 'reported', attempts: 0 }) }),
  ])
  const onDisk = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.units.length, 2)
  const byId = Object.fromEntries(onDisk.units.map(unit => [unit.sessionId, unit]))
  assert.equal(byId.s1.status, 'resumed')
  assert.equal(byId.s1.attempts, 1)
  assert.equal(byId.s2.status, 'reported')

  const reloaded = new __test.Ledger(file)
  await reloaded.load()
  assert.deepEqual(reloaded.state.units.map(unit => unit.sessionId).sort(), ['s1', 's2'])

  await writeFile(file, '{not json')
  const corrupt = new __test.Ledger(file)
  await corrupt.load()
  assert.deepEqual(corrupt.state.units, [])
  assert.equal(corrupt.state.version, 1)

  await rm(directory, { recursive: true, force: true })
})

test('emitter: N starts at zero, grows per resume started, and M is the scan total', async () => {
  const { __test } = await import('../index.js')
  const keeper = new __test.Keeper({}, { dataDir: path.join(tmpdir(), 'resume-keeper-emitter') })
  const seen = []
  const stop = keeper.emitter.subscribe(event => seen.push(event))

  keeper.publishEmitter({ phase: 'running', scanId: 'scan-1', total: 0, started: 0, resumed: 0 })
  assert.equal(keeper.emitterState().phase, 'running')

  keeper.emitResumeStarted({ sessionId: 's1', kind: 'agent', total: 3, resumed: 1 })
  assert.equal(keeper.emitterState().started, 1)
  assert.equal(keeper.emitterState().total, 3)

  keeper.emitResumeStarted({ sessionId: 's2', kind: 'agent', total: 3, resumed: 2 })
  assert.equal(keeper.emitterState().started, 2)
  assert.equal(keeper.emitterState().total, 3)

  // A manual resume with no scan total never shows N > M.
  keeper.emitResumeStarted({ sessionId: 's3', kind: 'agent', total: 1, resumed: 1 })
  const state = keeper.emitterState()
  assert.equal(state.started, 3)
  assert.ok(state.total >= state.started)

  keeper.publishEmitter({ phase: 'idle', finishedAt: new Date().toISOString() })
  assert.equal(keeper.emitterState().phase, 'idle')
  // The client chip reads lingerMs from this payload; it defaults to two minutes.
  assert.equal(state.lingerMs, 120000)
  assert.equal(keeper.emitterState().lingerMs, 120000)
  const seenBefore = seen.length
  assert.ok(seenBefore >= 4)
  stop()
  keeper.publishEmitter({ phase: 'idle' })
  assert.equal(seen.length, seenBefore, 'unsubscribed listeners are not called')
})

test('attempts are forgiven once the log advanced past the turn they were spent on', async () => {
  const { effectiveAttempts, decide, __test } = await import('../index.js')
  const analysis = { lastTurn: 19, turns: 19, open: false, endReason: 'interrupted', lastEventAt: Date.now() }
  const cfg = { maxAgeHours: 1, maxAttempts: 2, resumeChildren: false }

  // Two attempts on turn 18, and the session has since run turn 19: not a failure.
  const forgiven = effectiveAttempts({ count: 2, at: new Date().toISOString(), turn: 18 }, analysis)
  assert.equal(forgiven.count, 0)
  const resumed = decide({ analysis, cfg, now: Date.now(), live: false, attempts: forgiven, child: false })
  assert.equal(resumed.action, 'resume')

  // Two attempts on the very turn that keeps dying: capped until it moves.
  const sameTurn = effectiveAttempts({ count: 2, turn: 19 }, analysis)
  const capped = decide({ analysis, cfg, now: Date.now(), live: false, attempts: sameTurn, child: false })
  assert.equal(capped.status, 'capped')

  // Records from before the turn was tracked cannot be judged: forgiven once.
  const legacy = effectiveAttempts({ count: 2, at: new Date().toISOString() }, analysis)
  assert.equal(legacy.count, 0)
  assert.equal(legacy.forgiven, 2)
})
