/**
 * Resume Keeper — boot-time detection and automatic continuation of work that a
 * DSH exit interrupted.
 *
 * Every long-running unit of work in DSH eventually hangs off a Session turn:
 * a chat agent run, an in-process subagent, a workflow arm, a kanban
 * implementation worker, a scheduled delivery. The harness deliberately closes
 * an interrupted turn instead of continuing it (`interruptedTurnClosers` — see
 * `dsh-agent-loop`), so after a crash, a kill, or a forced restart the work
 * simply stops. This plugin watches for exactly that state and puts the turn
 * back on its feet:
 *
 * 1. A durable ledger under `$DSH_HOME/plugin-data/resume-keeper/state.json`
 *    records which agents were live in the previous process and which
 *    effectful tool calls were in flight.
 * 2. At boot it reads the tail of every persisted session, classifies the last
 *    turn (open / aborted-by-shutdown / aborted-by-user / failed / completed),
 *    and collects the unfinished tool calls, the last human request, and the
 *    last assistant text.
 * 3. For each resumable session it re-attaches through `sessionController`
 *    (which rebuilds the agent preset) and queues one marked continuation
 *    message, so the next turn verifies the real state instead of trusting a
 *    half-applied side effect.
 *
 * Remounts inside a live process (config reload, HMR) only report; a fresh
 * process resumes. Every attempt is capped, so a session that keeps dying
 * cannot become a restart loop.
 * @module @local/dsh-resume-keeper
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Required host services: agent registry, session store, durable logs, tools. */
export const inject = ['agents', 'sessions', 'sessionPersistence', 'tools']

/** Plugin display name used by logs. */
export const name = 'resume-keeper'

/** Tool names whose invocation usually leaves a side effect outside the log. */
const EFFECTFUL_TOOL = /^(bash|write|edit|apply_patch|plugin_manager|install_bundle|remove_bundle|job_|schedule_|memory_(write|update|delete|import|ruminate|resolve|skill|slot|room)|kanban_|mcp_events_|web_fetch|web_search)/

/** Cancel causes that mean "the system stopped this", not "the human stopped this". */
const SYSTEM_ABORT_CAUSES = new Set(['disposed', 'hook', 'legacy'])

/** Defaults for every knob the patch row may override. */
const DEFAULT_CONFIG = {
  /** Continue interrupted turns automatically. `false` = detect and report only. */
  autoResume: true,
  /** What a remount inside a live process does: report only, or resume too. */
  onReload: 'report',
  /** Milliseconds to wait after apply before scanning, so host services settle. */
  settleMs: 1500,
  /** Ignore sessions whose last event is older than this. */
  maxAgeHours: 24,
  /** Upper bound on sessions inspected per scan. */
  maxSessions: 400,
  /** Tail size read per session. */
  tailEvents: 400,
  /** Resume attempts allowed per session for the same turn; progress forgives them. */
  maxAttempts: 2,
  /** Turns one scan may resume; the rest stay recorded for a later sweep. */
  maxResumes: 3,
  /** Window for the attempt cap. */
  attemptWindowHours: 6,
  /** Resume interrupted subagent child sessions when no live/resuming parent owns the retry. */
  resumeChildren: true,
  /** How long the client chip keeps showing the last sweep after it finished. */
  lingerMs: 120000,
  /** Surface turns the human aborted (they are never resumed). */
  reportUserAborted: true,
  /** Register the agent-facing `resume_keeper` tool. */
  tool: true,
  /** Register the `/resume-keeper/api` HTTP surface for the Web client. */
  http: true,
  /** Ledger directory; defaults to `$DSH_HOME/plugin-data/resume-keeper`. */
  dataDir: undefined,
}

/**
 * Resolve the plugin data directory.
 * @returns absolute directory holding the ledger.
 */
function dataDir() {
  const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(home, 'plugin-data', 'resume-keeper')
}

/**
 * Normalize the patch-row config into the full default shape.
 * @param config - raw config object from the loader row.
 * @returns the effective config.
 */
function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const merged = { ...DEFAULT_CONFIG }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue
    merged[key] = value
  }
  merged.maxAgeHours = numberOr(merged.maxAgeHours, DEFAULT_CONFIG.maxAgeHours, 1)
  merged.maxAttempts = Math.round(numberOr(merged.maxAttempts, DEFAULT_CONFIG.maxAttempts, 0))
  merged.maxSessions = Math.round(numberOr(merged.maxSessions, DEFAULT_CONFIG.maxSessions, 1))
  merged.maxResumes = Math.round(numberOr(merged.maxResumes, DEFAULT_CONFIG.maxResumes, 0))
  merged.tailEvents = Math.round(numberOr(merged.tailEvents, DEFAULT_CONFIG.tailEvents, 20))
  merged.settleMs = Math.round(numberOr(merged.settleMs, DEFAULT_CONFIG.settleMs, 0))
  merged.attemptWindowHours = numberOr(merged.attemptWindowHours, DEFAULT_CONFIG.attemptWindowHours, 0)
  merged.lingerMs = Math.round(numberOr(merged.lingerMs, DEFAULT_CONFIG.lingerMs, 0))
  return merged
}

/**
 * Coerce one numeric config value.
 * @param value - candidate.
 * @param fallback - default when unusable.
 * @param min - smallest accepted value.
 * @returns the coerced number.
 */
function numberOr(value, fallback, min) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < min) return fallback
  return parsed
}

/**
 * One JSON document persisted atomically, with serialized writes.
 *
 * The ledger is the plugin's memory across process boundaries: which agents
 * were live when the previous process ended, which effectful calls were in
 * flight, and how many resume attempts each session already consumed.
 */
class Ledger {
  /**
   * @param file - absolute path of the state document.
   */
  constructor(file) {
    this.file = file
    this.state = emptyState()
    this.writes = Promise.resolve()
    this.dirty = false
  }

  /** Load the document, tolerating a missing or unreadable file. */
  async load() {
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && parsed.version === 1) this.state = normalizeState(parsed)
    } catch {
      // A missing or corrupt ledger is not fatal: the session logs still carry truth.
    }
    return this.state
  }

  /**
   * Mutate the state under the write queue.
   * @param mutate - synchronous mutation.
   * @returns completion once the mutation is durable.
   */
  async update(mutate) {
    const run = async () => {
      mutate(this.state)
      this.dirty = true
      await this.save()
      return this.state
    }
    const next = this.writes.then(run, run)
    this.writes = next.then(() => undefined, () => undefined)
    return next
  }

  /** Flush the in-memory state to disk (tmp + rename keeps it whole). */
  async save() {
    if (!this.dirty) return
    this.dirty = false
    const body = JSON.stringify(this.state, undefined, 2)
    await mkdir(path.dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${process.pid}.tmp`
    await writeFile(temporary, body, 'utf8')
    await rename(temporary, this.file)
  }
}

/**
 * Build a fresh ledger state.
 * @returns empty state document.
 */
function emptyState() {
  return {
    version: 1,
    process: undefined,
    live: {},
    calls: {},
    attempts: {},
    units: [],
    callsSeen: 0,
    lastScan: undefined,
    stats: { boots: 0, scans: 0, resumed: 0, failed: 0, skipped: 0 },
  }
}

/**
 * Defensively rebuild a state document read from disk.
 * @param parsed - decoded JSON.
 * @returns a state the plugin can mutate.
 */
function normalizeState(parsed) {
  const state = emptyState()
  if (parsed.process !== null && typeof parsed.process === 'object') state.process = parsed.process
  if (parsed.live !== null && typeof parsed.live === 'object') state.live = parsed.live
  if (parsed.calls !== null && typeof parsed.calls === 'object') state.calls = parsed.calls
  if (parsed.attempts !== null && typeof parsed.attempts === 'object') state.attempts = parsed.attempts
  if (Array.isArray(parsed.units)) state.units = parsed.units.filter(unit => unit !== null && typeof unit === 'object')
  if (parsed.lastScan !== null && typeof parsed.lastScan === 'object') state.lastScan = parsed.lastScan
  if (parsed.stats !== null && typeof parsed.stats === 'object') state.stats = { ...state.stats, ...parsed.stats }
  return state
}

/**
 * Extract the readable text of one message's content blocks.
 * @param content - array of content blocks.
 * @returns joined text, with non-text blocks marked.
 */
function plainText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (typeof block.type === 'string') parts.push(`[${block.type}]`)
  }
  return parts.join('\n').trim()
}

/**
 * Clip a string for prompt and UI display.
 * @param text - source text.
 * @param limit - maximum characters.
 * @returns the clipped text.
 */
function clip(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * Classify the tail of one session log.
 *
 * The classification is pure: it consumes the events of one persisted session
 * and reports what the last turn was doing when the process died, without
 * touching the host.
 * @param events - session events in sequence order.
 * @returns the analysed tail.
 */
export function analyzeTail(events) {
  const analysis = {
    turns: 0,
    lastTurn: undefined,
    open: false,
    openStep: false,
    endReason: undefined,
    endCause: undefined,
    startedAt: undefined,
    lastEventAt: undefined,
    lastUser: undefined,
    lastOtherUser: undefined,
    lastAssistant: undefined,
    pending: [],
    callsInTurn: 0,
    resultsInTurn: 0,
    resumeMarker: false,
  }
  /** @type {Map<string, { callId: string, name: string, arguments: string }>} */
  const pending = new Map()
  let currentTurn
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (typeof event.time === 'number') analysis.lastEventAt = event.time
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start': {
        analysis.turns += 1
        currentTurn = data.turn
        analysis.lastTurn = data.turn
        analysis.open = true
        analysis.openStep = false
        analysis.endReason = undefined
        analysis.endCause = undefined
        analysis.startedAt = event.time
        analysis.lastUser = undefined
        analysis.lastOtherUser = undefined
        analysis.lastAssistant = undefined
        analysis.callsInTurn = 0
        analysis.resultsInTurn = 0
        pending.clear()
        break
      }
      case 'turn/end': {
        if (currentTurn !== undefined && data.turn !== currentTurn) break
        analysis.open = false
        analysis.openStep = false
        analysis.endReason = data.reason?.kind
        analysis.endCause = data.reason?.reason?.kind
        break
      }
      case 'step/start':
        analysis.openStep = true
        break
      case 'step/end':
        analysis.openStep = false
        break
      case 'user/message': {
        if (data.role !== 'user') break
        const kind = data.source?.kind
        const text = textOf(data.content)
        if (kind === 'resume-keeper') analysis.resumeMarker = true
        if (text.length === 0) break
        if (kind === 'user') {
          analysis.lastUser = { text, source: kind, at: event.time }
        } else if (kind !== 'runtime-context' && analysis.lastOtherUser === undefined) {
          analysis.lastOtherUser = { text, source: kind, at: event.time }
        }
        break
      }
      case 'assistant/message': {
        const text = plainText(data.message?.content)
        if (text.length > 0) analysis.lastAssistant = { text, at: event.time }
        break
      }
      case 'tool/call': {
        analysis.callsInTurn += 1
        pending.set(String(data.callId), {
          callId: String(data.callId),
          name: String(data.name ?? 'unknown'),
          arguments: typeof data.arguments === 'string' ? data.arguments : '',
        })
        break
      }
      case 'tool/result': {
        analysis.resultsInTurn += 1
        const callId = data.message?.toolCallId ?? data.callId
        if (callId === undefined) pending.delete(pending.keys().next().value)
        else pending.delete(String(callId))
        break
      }
      default:
        break
    }
  }
  analysis.pending = [...pending.values()]
  return analysis
}

/**
 * Attempts that still count against the cap.
 *
 * A resume that actually produced a later turn was not a failure: when the log
 * advanced past the turn an attempt was spent on, that attempt is forgiven so a
 * session that survives many restarts is not eventually abandoned.
 * @param record - stored attempt record, if any.
 * @param analysis - current tail analysis.
 * @returns the effective attempt record.
 */
export function effectiveAttempts(record, analysis) {
  if (record === undefined || record === null) return { count: 0 }
  // Records written before `turn` existed cannot be judged against a turn: forgive once.
  if (!Number.isFinite(record.turn)) return { count: 0, forgiven: record.count }
  if (analysis.lastTurn > record.turn) return { count: 0, forgiven: record.count }
  return record
}

/**
 * Whether a stored session header describes a delegated child.
 * @param header - session header from the persistence snapshot.
 * @returns true for a subagent child session.
 */
export function isChildHeader(header) {
  return header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0
}

/**
 * Precedence between an interrupted delegated child and the parent turn that
 * spawned it.
 *
 * A child is only driven on its own when nothing above it can re-dispatch the
 * work: a live parent, a parent whose continuation an earlier sweep already
 * queued for the same turn, and a parent this sweep is about to resume all
 * remain the owner. A dead, completed, stale, capped, failed, or human-stopped
 * parent cannot re-dispatch, so the child becomes the retry target. The
 * `resumeChildren: false` escape hatch restores the old report-only behaviour.
 *
 * @param input - `child`, the effective config, and optional parent facts
 *   (`{ sessionId, live }`, `{ sessionId, pending, turn }`, or
 *   `{ sessionId, resumable, turn }`).
 * @returns a report decision when the parent owns the retry, otherwise undefined.
 */
export function childPrecedence(input) {
  const { child, cfg, parent } = input
  if (child !== true) return undefined
  if (cfg.resumeChildren === false) {
    return {
      action: 'report',
      status: 'reported',
      reason: 'interrupted child session; its parent owns the retry (resumeChildren is false)',
    }
  }
  if (parent === undefined || parent === null) return undefined
  if (parent.live === true) {
    return {
      action: 'report',
      status: 'reported',
      reason: `parent session ${parent.sessionId} is live in this process; it owns the retry`,
    }
  }
  if (parent.pending === true) {
    return {
      action: 'report',
      status: 'reported',
      reason: `parent session ${parent.sessionId} was already queued for turn ${parent.turn}; it owns the retry`,
    }
  }
  if (parent.resumable === true) {
    return {
      action: 'report',
      status: 'reported',
      reason: `parent session ${parent.sessionId} is interrupted and resumable (turn ${parent.turn}); it owns the retry`,
    }
  }
  return undefined
}

/**
 * Decide what to do with one interrupted session.
 *
 * Detection is expressed as conditions over the observed log, never as a list
 * of known-bad sessions. Delegated children first yield to a parent that can
 * still re-dispatch their turn (see {@link childPrecedence}).
 * @param input - analysis, snapshot metadata, config, ledger facts, and child/parent facts.
 * @returns the decision.
 */
export function decide(input) {
  const decision = decideBase(input)
  if (decision.action !== 'resume' || input.child !== true) return decision
  return childPrecedence(input) ?? decision
}

/**
 * The decision table without child/parent precedence.
 * @param input - analysis, config, and ledger facts.
 * @returns the base decision.
 */
function decideBase(input) {
  const { analysis, cfg, now, live, attempts } = input
  if (live) return { action: 'skip', status: 'live', reason: 'agent is live in this process' }
  if (analysis.turns === 0) return { action: 'skip', status: 'skipped', reason: 'session never started a turn' }
  const age = now - (analysis.lastEventAt ?? now)
  if (age > cfg.maxAgeHours * 3600_000) {
    return { action: 'skip', status: 'stale', reason: `last activity ${Math.round(age / 3600_000)}h ago` }
  }
  if (attempts.count >= cfg.maxAttempts) {
    return {
      action: 'skip',
      status: 'capped',
      reason: `${attempts.count} resume attempt(s) spent on turn ${attempts.turn ?? '?'} and it has not moved`,
    }
  }
  if (analysis.open) {
    return {
      action: 'resume',
      status: 'resumed',
      reason: `turn ${analysis.lastTurn} never ended (process died mid-turn)`,
    }
  }
  const reason = analysis.endReason
  if (reason === 'interrupted') {
    return { action: 'resume', status: 'resumed', reason: `turn ${analysis.lastTurn} was crash-closed and never continued` }
  }
  if (reason === 'aborted') {
    if (analysis.endCause === 'user') {
      return cfg.reportUserAborted
        ? { action: 'report', status: 'reported', reason: 'the human stopped this turn' }
        : { action: 'skip', status: 'skipped', reason: 'the human stopped this turn' }
    }
    if (analysis.endCause === 'parent') {
      return { action: 'report', status: 'reported', reason: 'a parent agent cancelled this turn' }
    }
    if (SYSTEM_ABORT_CAUSES.has(analysis.endCause ?? '')) {
      return { action: 'resume', status: 'resumed', reason: `turn ${analysis.lastTurn} was aborted by process shutdown (${analysis.endCause})` }
    }
    return { action: 'report', status: 'reported', reason: `turn ${analysis.lastTurn} was aborted (${analysis.endCause ?? 'unknown cause'})` }
  }
  if (reason === 'error') {
    return { action: 'report', status: 'reported', reason: `turn ${analysis.lastTurn} failed with an error; left for the human` }
  }
  if (reason === 'blocked' || reason === 'max-tokens') {
    return { action: 'report', status: 'reported', reason: `turn ${analysis.lastTurn} ended ${reason}; left for the human` }
  }
  return { action: 'skip', status: 'skipped', reason: 'last turn completed' }
}

/**
 * Render the continuation message a resumed turn receives.
 *
 * The text is deliberately explicit about uncertainty: after a crash the
 * runtime cannot know whether a side effect committed, so the model is told to
 * verify before repeating.
 * @param input - analysed tail and session facts.
 * @returns prompt text.
 */
export function resumePrompt(input) {
  const { analysis, sessionId, cwd, effectful } = input
  const request = analysis.lastUser ?? analysis.lastOtherUser
  const lines = [
    '<resume_after_interrupt>',
    'The DeepSeek Harness process stopped while this turn was still in progress (crash, kill, or forced shutdown).',
    'The runtime has re-attached to this session and repaired the log, so nothing below is still running.',
    '',
    'What the durable log says:',
    `- session: ${sessionId}`,
    `- workspace: ${cwd ?? '(unknown)'}`,
    request === undefined ? '- last human request: (not recorded)' : `- last human request: "${clip(request.text, 600)}"`,
  ]
  if (analysis.pending.length === 0) {
    lines.push('- unfinished tool calls: none')
  } else {
    lines.push(`- unfinished tool calls (${analysis.pending.length}) — outcome unknown:`)
    for (const call of analysis.pending.slice(0, 12)) {
      const args = clip(call.arguments, 160)
      const flag = effectful(call.name) ? ' EFFECTFUL — verify before repeating' : ''
      lines.push(`  · ${call.name}(${args})${flag}`)
    }
  }
  if (analysis.lastAssistant !== undefined) lines.push(`- last assistant text: "${clip(analysis.lastAssistant.text, 400)}"`)
  lines.push(
    '',
    'Continue this work from exactly this state. Check the real state of the workspace and any external system the',
    'interrupted calls touched before acting, and never blindly repeat a write, install, post, payment, or dispatch.',
    'If the work is already complete, say so in one line and stop. If it cannot continue, say what is missing.',
    '</resume_after_interrupt>',
  )
  return lines.join('\n')
}

/**
 * One-shot emitters: the Web client cannot import host code, so the resuming
 * progress is exposed as `subscribe(listener) -> unsubscribe` and the client
 * half polls the HTTP surface (see `registerHttp`).
 */
class KeeperEmitter {
  constructor() {
    /** @type {Set<(event: object) => void>} */
    this.listeners = new Set()
    this.state = {
      phase: 'idle',
      scanId: undefined,
      total: 0,
      started: 0,
      resumed: 0,
      reported: 0,
      skipped: 0,
      failed: 0,
      finishedAt: undefined,
    }
  }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(event) {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // A broken listener must not break a resume.
      }
    }
  }
}

/**
 * The runtime: ledger, host context, and the last scan report.
 */
class Keeper {
  /**
   * @param ctx - host context.
   * @param cfg - normalized config.
   */
  constructor(ctx, cfg) {
    this.ctx = ctx
    this.cfg = cfg
    const directory = typeof cfg.dataDir === 'string' && cfg.dataDir.length > 0 ? cfg.dataDir : dataDir()
    this.ledger = new Ledger(path.join(directory, 'state.json'))
    this.emitter = new KeeperEmitter()
    this.emitter.state.lingerMs = Number.isFinite(cfg.lingerMs) ? cfg.lingerMs : DEFAULT_CONFIG.lingerMs
    this.scanning = undefined
    this.started = false
    this.mode = 'boot'
    this.previous = undefined
  }

  /**
   * Publish the state the sidebar chip renders: `N/M` = resumed / total
   * interrupted found by the boot scan, plus the phase and last completion.
   * @param patch - fields to merge.
   */
  publishEmitter(patch) {
    Object.assign(this.emitter.state, patch)
    this.emitter.publish({ ...this.emitter.state, at: new Date().toISOString() })
    return this.emitter.state
  }

  /**
   * Called after one resume was queued: N (started) moves up, M is the total
   * the boot scan classified.
   * @param detail - { sessionId, kind, total, resumed }.
   */
  emitResumeStarted(detail) {
    const total = Math.max(detail.total ?? 0, this.emitter.state.started + 1)
    this.publishEmitter({
      phase: 'running',
      total,
      started: this.emitter.state.started + 1,
      resumed: this.emitter.state.resumed + 1,
      lastSessionId: detail.sessionId,
      lastKind: detail.kind,
    })
  }

  /**
   * The sidebar-facing snapshot (also the `/api/state` payload).
   */
  emitterState() {
    return { ...this.emitter.state, at: new Date().toISOString() }
  }

  /** Load the ledger and stamp this process, deciding boot vs reload. */
  async start() {
    if (this.started) return
    this.started = true
    await this.ledger.load()
    const previous = this.ledger.state.process
    this.previous = previous
    const knownCwds = new Set(Array.isArray(previous?.cwds) ? previous.cwds : [])
    for (const entry of Object.values(this.ledger.state.live)) {
      if (typeof entry?.cwd === 'string') knownCwds.add(entry.cwd)
    }
    this.knownCwds = knownCwds
    const mark = {
      pid: process.pid,
      startMs: Math.round(Date.now() - process.uptime() * 1000),
      bootAt: new Date().toISOString(),
      cwds: [...knownCwds],
    }
    const sameProcess = previous !== undefined
      && previous.pid === mark.pid
      && Math.abs((previous.startMs ?? 0) - mark.startMs) < 2000
    this.mode = sameProcess ? 'reload' : 'boot'
    await this.ledger.update(state => {
      state.process = mark
      state.stats.boots += sameProcess ? 0 : 1
    })
  }

  /**
   * Track one live agent in the ledger.
   * @param agent - the live agent.
   */
  noteLive(agent) {
    const id = agent?.id
    if (typeof id !== 'string') return
    void this.ledger.update(state => {
      state.live[id] = {
        since: new Date().toISOString(),
        cwd: agent.session?.header?.cwd,
        parent: agent.session?.header?.parentSession,
      }
    }).catch(() => undefined)
  }

  /**
   * Forget one agent that left the registry.
   * @param agent - the disposed agent.
   */
  noteDead(agent) {
    const id = agent?.id
    if (typeof id !== 'string') return
    void this.ledger.update(state => {
      delete state.live[id]
    }).catch(() => undefined)
  }

  /**
   * Journal one effectful call before it runs.
   * @param exec - tool execution input.
   */
  noteCall(exec) {
    if (!EFFECTFUL_TOOL.test(String(exec?.name ?? ''))) return
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string') return
    const key = `${sessionId}:${String(exec.callId)}`
    void this.ledger.update(state => {
      state.calls[key] = { session: sessionId, call: String(exec.callId), tool: String(exec.name), at: new Date().toISOString() }
      state.callsSeen += 1
    }).catch(() => undefined)
  }

  /**
   * Close one journalled call after it settles.
   * @param exec - settled tool execution.
   */
  noteResult(exec) {
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string') return
    const key = `${sessionId}:${String(exec.callId)}`
    if (this.ledger.state.calls[key] === undefined) return
    void this.ledger.update(state => {
      delete state.calls[key]
    }).catch(() => undefined)
  }

  /**
   * Emit one greppable line without letting logging break a resume.
   * @param message - line text.
   */
  log(message) {
    try {
      const logger = typeof this.ctx.logger === 'function' ? this.ctx.logger('resume-keeper') : this.ctx.logger
      if (logger !== undefined && typeof logger.info === 'function') logger.info(message)
    } catch {
      // A host without a logger is not an error.
    }
  }

  /**
   * Find the ancestor that still owns an interrupted child's retry.
   *
   * Walks the durable `parentSession` chain. An ancestor owns the re-dispatch
   * when it is live, when an earlier sweep already queued the same turn, or when
   * this sweep will resume it. A child ancestor that cannot own the retry passes
   * the question further up, so a nested delegation resolves to the turn that
   * really runs the child.
   * @param parentSession - direct parent id from the child header.
   * @param describe - async lookup of one stored session's facts.
   * @param liveAgents - ids of agents live in this process.
   * @param liveSessions - ids of sessions live in this process.
   * @param seen - cycle guard.
   * @returns owner facts, or undefined when no ancestor can re-dispatch.
   */
  async findOwner(parentSession, describe, liveAgents, liveSessions, seen = new Set()) {
    const sessionId = parentSession
    if (typeof sessionId !== 'string' || sessionId.length === 0 || seen.has(sessionId)) return undefined
    seen.add(sessionId)
    if (liveAgents.has(sessionId) || liveSessions.has(sessionId)) return { sessionId, live: true }
    const facts = await describe(sessionId)
    if (facts === undefined) return undefined
    if (facts.queuedTurn !== undefined && facts.queuedTurn === facts.analysis.lastTurn) {
      return { sessionId, pending: true, turn: facts.analysis.lastTurn }
    }
    if (facts.child === true) {
      const ancestor = await this.findOwner(facts.header?.parentSession, describe, liveAgents, liveSessions, seen)
      if (ancestor !== undefined) return ancestor
    }
    if (facts.decision.action === 'resume') return { sessionId, resumable: true, turn: facts.analysis.lastTurn }
    return undefined
  }

  /**
   * Facts about one stored session, for ancestor precedence on the explicit path.
   * @param sessionId - durable session id.
   * @returns facts, or undefined when the session is not stored or readable.
   */
  async describePersisted(sessionId) {
    let snapshot
    try {
      snapshot = typeof this.ctx.sessionPersistence.stat === 'function'
        ? await this.ctx.sessionPersistence.stat(sessionId)
        : (await this.ctx.sessionPersistence.list()).find(item => item?.header?.id === sessionId)
    } catch {
      return undefined
    }
    if (snapshot?.header === undefined) return undefined
    let analysis
    try {
      analysis = await this.tailAnalysis(snapshot)
    } catch {
      return undefined
    }
    if (analysis === undefined) return undefined
    const attempts = effectiveAttempts(this.ledger.state.attempts[sessionId], analysis)
    const decision = decide({ analysis, cfg: this.cfg, now: Date.now(), live: false, attempts, child: false })
    const queued = this.ledger.state.units.find(unit => unit.sessionId === sessionId && unit.action === 'resume' && unit.status === 'queued')
    return {
      header: snapshot.header,
      analysis,
      decision,
      child: isChildHeader(snapshot.header),
      queuedTurn: queued?.turn,
    }
  }

  /**
   * Inspect stored sessions and resume the ones an exit interrupted.
   * @param options - scan origin and whether resumes are allowed.
   * @returns the scan report.
   */
  async scan(options = {}) {
    if (this.scanning !== undefined) return this.scanning
    const run = this.runScan(options).finally(() => {
      this.scanning = undefined
    })
    this.scanning = run
    return run
  }

  /**
   * Implement one scan.
   * @param options - scan origin and resume permission.
   * @returns the scan report.
   */
  async runScan(options) {
    const cfg = this.cfg
    const ctx = this.ctx
    const resumeAllowed = options.resume ?? (this.mode === 'boot' ? cfg.autoResume : cfg.onReload === 'resume')
    const snapshots = await ctx.sessionPersistence.list()
    const liveAgents = new Set(ctx.agents.list().map(agent => agent.id))
    const liveSessions = new Set(ctx.sessions.list().map(session => session.id))
    const state = this.ledger.state
    const carriedLive = Object.keys(state.live)
    const carriedCalls = state.calls
    const now = Date.now()
    const report = {
      at: new Date(now).toISOString(),
      mode: this.mode,
      resumeAllowed,
      inspected: 0,
      interrupted: 0,
      resumed: 0,
      childResumes: 0,
      units: [],
      carriedLive: carriedLive.length,
      carriedCalls: Object.keys(carriedCalls).length,
    }
    this.publishEmitter({
      phase: 'running',
      scanId: report.at,
      total: 0,
      started: 0,
      resumed: 0,
      reported: 0,
      skipped: 0,
      failed: 0,
      mode: this.mode,
      resumeAllowed,
    })
    const ordered = [...snapshots].sort((left, right) => (right.eventCount ?? 0) - (left.eventCount ?? 0))
    const limit = Math.min(ordered.length, cfg.maxSessions)
    const previousBootAt = Date.parse(this.previous?.bootAt ?? '')
    const createdSince = Number.isFinite(previousBootAt) ? previousBootAt - 5 * 60_000 : undefined
    // First pass: classify every in-scope session without touching the host, so a
    // child's precedence sees what this sweep will do with its parent no matter
    // which of the two the iteration reaches first.
    /** @type {Array<{snapshot: object, sessionId: string, analysis: object, attempts: object, child: boolean, baseDecision: object}>} */
    const candidates = []
    for (const snapshot of ordered.slice(0, limit)) {
      const sessionId = snapshot?.header?.id
      if (typeof sessionId !== 'string') continue
      if (liveAgents.has(sessionId) || liveSessions.has(sessionId)) continue
      let analysis
      try {
        analysis = await this.tailAnalysis(snapshot)
      } catch (error) {
        report.units.push({ sessionId, status: 'error', reason: `unreadable log: ${String(error)}` })
        continue
      }
      if (analysis === undefined) continue
      // Scope: only work the crashed process owned — still-live in it, holding one
      // of its journalled calls, active during its lifetime, created during it, or
      // in one of its workspaces. Without this the scan would reach sessions of
      // every other profile sharing DSH_HOME.
      const known = state.live[sessionId] !== undefined
        || Object.values(carriedCalls).some(call => call.session === sessionId)
        || (this.knownCwds !== undefined && typeof snapshot.header?.cwd === 'string' && this.knownCwds.has(snapshot.header.cwd))
      const young = createdSince !== undefined && (snapshot.header?.createdAt ?? 0) >= createdSince
      const previousStart = this.previous?.startMs
      const duringCrash = Number.isFinite(previousStart)
        && (analysis.lastEventAt ?? 0) >= previousStart - 60_000
      if (!known && !young && !duringCrash) continue
      report.inspected += 1
      const attempts = effectiveAttempts(state.attempts[sessionId], analysis)
      const child = isChildHeader(snapshot.header)
      const baseDecision = decide({ analysis, cfg, now, live: false, attempts, child: false })
      candidates.push({ snapshot, sessionId, analysis, attempts, child, baseDecision })
    }
    const candidateById = new Map(candidates.map(candidate => [candidate.sessionId, candidate]))
    // A continuation an earlier sweep queued still owns the turn it was queued
    // for; only a log that advanced past that turn releases it. (This sweep has
    // queued nothing yet, so every entry here is genuinely earlier.)
    const queuedUnits = new Map()
    for (const unit of state.units) {
      if (unit?.action === 'resume' && unit?.status === 'queued' && typeof unit.sessionId === 'string') {
        queuedUnits.set(unit.sessionId, unit)
      }
    }
    const describeCandidate = async id => {
      const candidate = candidateById.get(id)
      if (candidate === undefined) return undefined
      return {
        header: candidate.snapshot.header,
        analysis: candidate.analysis,
        decision: candidate.baseDecision,
        child: candidate.child,
        queuedTurn: queuedUnits.get(id)?.turn,
      }
    }
    // A parent outside this sweep's inspected window (maxSessions/maxAge) still
    // decides precedence: read it on demand rather than let the child guess.
    const describeOwner = async id => (await describeCandidate(id)) ?? this.describePersisted(id)
    // Second pass: apply child/parent precedence, then record and drive.
    for (const candidate of candidates) {
      const { snapshot, sessionId, analysis, attempts, child } = candidate
      const journalled = Object.values(carriedCalls).filter(call => call.session === sessionId)
      const parent = child
        ? await this.findOwner(snapshot.header?.parentSession, describeOwner, liveAgents, liveSessions)
        : undefined
      const decision = decide({ analysis, cfg, now, live: false, attempts, child, parent })
      if (decision.action === 'skip' && analysis.turns > 0 && decision.status === 'skipped' && analysis.endReason === 'completed') continue
      if (decision.action === 'skip' && decision.status === 'stale') continue
      const unit = {
        sessionId,
        ...(child ? { child: true } : {}),
        cwd: snapshot.header?.cwd,
        title: snapshot.header?.title,
        action: decision.action,
        status: decision.status,
        reason: decision.reason,
        turn: analysis.lastTurn,
        pendingCalls: analysis.pending.map(call => call.name),
        journalled: journalled.map(call => call.tool),
        lastUser: clip((analysis.lastUser ?? analysis.lastOtherUser)?.text ?? '', 200) || undefined,
        detectedAt: new Date(now).toISOString(),
      }
      if (decision.action === 'resume') report.interrupted += 1
      report.units.push(unit)
      await this.recordUnit(unit)
      if (decision.action !== 'resume' || !resumeAllowed) {
        if (decision.action === 'resume') unit.reason = `${unit.reason} (resume disabled)`
        continue
      }
      // A crash can leave a dozen turns open at once and every resume is a full
      // model turn, so one sweep spends a bounded budget: the rest stay in the
      // ledger for `resume_keeper` or a later scan.
      if (report.resumed >= cfg.maxResumes) {
        unit.reason = `${unit.reason} (resume budget ${cfg.maxResumes} spent)`
        await this.recordUnit(unit)
        continue
      }
      await this.ledger.update(next => {
        next.attempts[sessionId] = { count: attempts.count + 1, at: new Date(now).toISOString(), turn: analysis.lastTurn }
      })
      try {
        const agent = await this.attach(sessionId)
        const message = resumeMessage({ analysis, sessionId, cwd: snapshot.header?.cwd, effectful: name => EFFECTFUL_TOOL.test(name) })
        if (ctx.agents.get(agent.id) !== agent) throw new Error('agent vanished before the continuation was queued')
        agent.followup(message)
        unit.status = 'queued'
        unit.queuedAt = new Date().toISOString()
        // Durably commit the repaired log + queued continuation before reporting.
        if (agent.session !== undefined) await ctx.sessions.flush(agent.session).catch(() => undefined)
        report.resumed += 1
        if (child) report.childResumes += 1
        this.log(`queued continuation session=${sessionId} child=${child} turn=${analysis.lastTurn} reason=${JSON.stringify(decision.reason)}`)
        this.emitResumeStarted({
          sessionId,
          kind: unit.kind,
          total: Math.max(report.interrupted, report.resumed),
          resumed: report.resumed,
        })
        await this.recordUnit(unit)
      } catch (error) {
        unit.status = 'failed'
        unit.error = String(error?.message ?? error)
        report.units[report.units.length - 1] = unit
        await this.recordUnit(unit)
      }
    }
    await this.ledger.update(next => {
      next.lastScan = { ...report, units: report.units.slice(0, 100) }
      next.stats.scans += 1
      next.stats.resumed += report.resumed
      next.stats.failed += report.units.filter(unit => unit.status === 'failed').length
      for (const sessionId of carriedLive) {
        if (next.live[sessionId] !== undefined && !liveAgents.has(sessionId)) delete next.live[sessionId]
      }
      for (const [key, call] of Object.entries(carriedCalls)) {
        if (!liveAgents.has(call.session)) delete next.calls[key]
      }
    })
    this.lastReport = report
    this.publishEmitter({
      phase: 'idle',
      finishedAt: new Date().toISOString(),
      total: report.interrupted,
      resumed: report.resumed,
      started: report.resumed,
      reported: report.units.filter(unit => unit.status === 'reported').length,
      skipped: report.units.filter(unit => unit.status === 'skipped').length,
      failed: report.units.filter(unit => unit.status === 'failed').length,
      inspected: report.inspected,
    })
    return report
  }

  /**
   * Continue one interrupted session on explicit request.
   *
   * Shares the guards of the automatic path: a live session is never touched, an
   * attempt is durably counted before the continuation is queued, and the unit is
   * recorded so the ledger tells the same story afterwards.
   * @param sessionId - durable session identity.
   * @returns the unit that was queued.
   */
  async resumeSession(sessionId) {
    const liveAgents = new Set(this.ctx.agents.list().map(agent => agent.id))
    const liveSessions = new Set(this.ctx.sessions.list().map(session => session.id))
    if (liveAgents.has(sessionId) || liveSessions.has(sessionId)) {
      throw new Error(`session ${sessionId} is live in this process; refusing to resume it`)
    }
    const analysis = await this.tailAnalysis({ header: { id: sessionId } })
    if (analysis === undefined) throw new Error(`session ${sessionId} has no readable log`)
    const snapshot = (typeof this.ctx.sessionPersistence.stat === 'function'
      ? await this.ctx.sessionPersistence.stat(sessionId)
      : undefined) ?? {}
    const attempts = effectiveAttempts(this.ledger.state.attempts[sessionId], analysis)
    const child = isChildHeader(snapshot.header)
    const parent = child
      ? await this.findOwner(snapshot.header?.parentSession, id => this.describePersisted(id), liveAgents, liveSessions)
      : undefined
    const decision = decide({
      analysis,
      cfg: this.cfg,
      now: Date.now(),
      live: false,
      attempts,
      child,
      parent,
    })
    if (decision.action !== 'resume') {
      throw new Error(`session ${sessionId} is not resumable: ${decision.reason}`)
    }
    const unit = {
      sessionId,
      ...(child ? { child: true } : {}),
      cwd: snapshot.header?.cwd,
      title: snapshot.header?.title,
      action: decision.action,
      status: 'queued',
      reason: decision.reason,
      turn: analysis.lastTurn,
      pendingCalls: analysis.pending.map(call => call.name),
      journalled: [],
      lastUser: clip((analysis.lastUser ?? analysis.lastOtherUser)?.text ?? '', 200) || undefined,
      detectedAt: new Date().toISOString(),
    }
    await this.ledger.update(next => {
      next.attempts[sessionId] = { count: attempts.count + 1, at: new Date().toISOString(), turn: analysis.lastTurn }
    })
    try {
      const agent = await this.attach(sessionId)
      const message = resumeMessage({ analysis, sessionId, cwd: snapshot.header?.cwd, effectful: name => EFFECTFUL_TOOL.test(name) })
      if (this.ctx.agents.get(agent.id) !== agent) throw new Error('agent vanished before the continuation was queued')
      agent.followup(message)
      unit.queuedAt = new Date().toISOString()
      if (agent.session !== undefined) await this.ctx.sessions.flush(agent.session).catch(() => undefined)
      this.log(`queued continuation session=${sessionId} child=${child} turn=${analysis.lastTurn} reason=${JSON.stringify(decision.reason)}`)
      this.emitResumeStarted({ sessionId, kind: unit.kind, total: 1, resumed: 1 })
    } catch (error) {
      unit.status = 'failed'
      unit.error = String(error?.message ?? error)
      await this.recordUnit(unit)
      throw error
    }
    await this.recordUnit(unit)
    return unit
  }

  /**
   * Read and analyse the tail of one stored session.
   * @param snapshot - persistence snapshot.
   * @returns the analysis, or undefined when there is nothing to read.
   */
  async tailAnalysis(snapshot) {
    let current = snapshot
    if (current?.eventCount === undefined && typeof this.ctx.sessionPersistence.stat === 'function') {
      current = (await this.ctx.sessionPersistence.stat(snapshot.header.id)) ?? snapshot
    }
    const count = current?.eventCount
    const offset = count === undefined ? 0 : Math.max(0, count - this.cfg.tailEvents)
    const handle = await this.ctx.sessionPersistence.open(snapshot.header.id, 'read')
    try {
      const slice = await handle.read(offset, count === undefined ? undefined : this.cfg.tailEvents)
      return analyzeTail(slice.events)
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  /**
   * Re-attach the agent that owns one persisted session.
   * @param sessionId - durable session identity.
   * @returns the live agent.
   */
  async attach(sessionId) {
    const controller = this.ctx.get?.('sessionController')
    if (controller !== undefined && typeof controller.resolveAgent === 'function') {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved !== null && typeof resolved === 'object' && 'agent' in resolved && resolved.agent !== undefined) return resolved.agent
      if (resolved !== null && typeof resolved === 'object' && 'error' in resolved) throw resolved.error
      throw new Error(`session ${sessionId} did not resolve to an agent`)
    }
    const handle = await this.ctx.agents.resume({ resumeSessionId: sessionId })
    return handle.agent
  }

  /**
   * Merge one unit into the ledger's unit list.
   * @param unit - unit to record.
   */
  async recordUnit(unit) {
    await this.ledger.update(state => {
      const index = state.units.findIndex(item => item.sessionId === unit.sessionId)
      if (index >= 0) state.units[index] = { ...state.units[index], ...unit }
      else state.units.unshift(unit)
      if (state.units.length > 200) state.units.length = 200
    })
  }

  /** Public status view for the tool and the HTTP surface. */
  status() {
    const state = this.ledger.state
    return {
      mode: this.mode,
      process: state.process,
      autoResume: this.cfg.autoResume,
      onReload: this.cfg.onReload,
      stats: state.stats,
      lastScan: state.lastScan,
      units: state.units.slice(0, 40),
      live: Object.keys(state.live),
      calls: Object.values(state.calls).slice(0, 40),
    }
  }
}

/**
 * Build the frozen user message that carries a continuation.
 * @param input - session facts and prompt text.
 * @returns the user message.
 */
export function resumeMessage(input) {
  const text = resumePrompt(input)
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([{ type: 'text', text }]),
    source: Object.freeze({ kind: 'resume-keeper', reason: 'interrupted-turn' }),
  })
}

/**
 * JSON-clean copy: the host rejects a tool result that is not lossless JSON, and
 * ledger records legitimately carry `undefined` (an unrecorded turn, a missing title).
 * @param value - any tool result.
 * @returns the same value with `undefined` members dropped.
 */
function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Register the agent-facing control tool.
 * @param keeper - runtime.
 */
function registerTool(keeper) {
  const handle = keeper.ctx.tools.register({
    name: 'resume_keeper',
    description:
      'Inspect and drive Resume Keeper: which sessions an exit interrupted, what was unfinished, and whether they were continued. Actions: status (default), scan (detect now), resume (attach one or all and continue them), dismiss (forget a session).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'scan', 'resume', 'dismiss'], description: 'Operation; defaults to status.' },
        sessionId: { type: 'string', description: 'Target session for resume/dismiss; omit to resume every detected session.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          mode: { type: 'string' },
          autoResume: { type: 'boolean' },
          lastScan: { type: 'object' },
          units: { type: 'array', items: { type: 'object' } },
          ok: { type: 'boolean' },
          detail: { type: 'string' },
        },
        additionalProperties: true,
      },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value, undefined, 2) }],
    },
    async execute(args) {
      const action = typeof args?.action === 'string' ? args.action : 'status'
      if (action === 'status') return plain(keeper.status())
      if (action === 'scan') return plain(await keeper.scan({ resume: false, reason: 'tool' }))
      if (action === 'dismiss') {
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : undefined
        if (sessionId === undefined) return { ok: false, detail: 'sessionId is required to dismiss' }
        await keeper.ledger.update(state => {
          state.units = state.units.filter(unit => unit.sessionId !== sessionId)
          delete state.attempts[sessionId]
        })
        return { ok: true, detail: `dismissed ${sessionId}` }
      }
      const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : undefined
      if (sessionId === undefined) {
        const report = plain(await keeper.scan({ resume: true, reason: 'tool' }))
        return { ok: true, ...report }
      }
      try {
        const unit = await keeper.resumeSession(sessionId)
        return { ok: true, detail: `queued continuation for ${sessionId}`, unit: plain(unit) }
      } catch (error) {
        return { ok: false, detail: String(error?.message ?? error) }
      }
    },
  })
  return handle
}

/**
 * Register the HTTP surface the Web client polls.
 * @param keeper - runtime.
 */
function registerHttp(keeper) {
  const ctx = keeper.ctx
  const responder = async (req, res) => {
    const connection = ctx.get?.('connection')
    const rejection = connection?.requestRejection?.(req)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end()
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (req.method === 'GET' && url.pathname === '/resume-keeper/api/state') {
        sendJson(res, 200, keeper.status())
        return
      }
      if (req.method === 'GET' && url.pathname === '/resume-keeper/api/emitter') {
        // The sidebar chip polls this: cheap, no disk IO, host-auth gated.
        sendJson(res, 200, keeper.emitterState())
        return
      }
      if (req.method === 'POST' && url.pathname === '/resume-keeper/api/scan') {
        const report = await keeper.scan({ resume: false, reason: 'http' })
        sendJson(res, 200, report)
        return
      }
      if (req.method === 'POST' && url.pathname === '/resume-keeper/api/resume') {
        const report = await keeper.scan({ resume: true, reason: 'http' })
        sendJson(res, 200, report)
        return
      }
      sendJson(res, 404, { error: `unknown resume-keeper route ${req.method} ${url.pathname}` })
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
  const web = ctx.get?.('webServer')
  if (web === undefined || typeof web.register !== 'function') return () => {}
  return web.register({ kind: 'prefix', path: '/resume-keeper/api', handler: responder })
}

/**
 * Log a warning without ever letting logging break the plugin.
 * @param ctx - host context.
 * @param message - warning text.
 * @param error - optional cause.
 */
function warn(ctx, message, error) {
  try {
    const logger = typeof ctx.logger === 'function' ? ctx.logger('resume-keeper') : ctx.logger
    if (logger !== undefined && typeof logger.warn === 'function') logger.warn(message, error)
  } catch {
    // A host without a logger is not an error.
  }
}

/**
 * Write one JSON response.
 * @param res - HTTP response.
 * @param status - status code.
 * @param value - JSON body.
 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value, undefined, 2)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/**
 * Stand up the plugin: ledger, live tracking, boot scan, tool, HTTP.
 * @param ctx - host context.
 * @param config - patch-row config.
 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const keeper = new Keeper(ctx, cfg)
  const boot = keeper.start().catch(error => {
    warn(ctx, 'ledger start failed', error)
  })

  ctx.on('agent/created', payload => keeper.noteLive(payload?.agent))
  ctx.on('agent/disposed', payload => keeper.noteDead(payload?.agent))
  ctx.on('tools/pre-execute', (exec, next) => {
    keeper.noteCall(exec)
    return next()
  })
  ctx.on('tools/result', exec => keeper.noteResult(exec))

  if (cfg.tool) ctx.effect(() => registerTool(keeper), 'resume-keeper: control tool')
  if (cfg.http) ctx.effect(() => registerHttp(keeper), 'resume-keeper: status HTTP API')

  const timer = setTimeout(() => {
    void boot
      .then(() => keeper.scan({ reason: 'boot' }))
      .catch(error => {
        warn(ctx, 'boot scan failed', error)
      })
  }, cfg.settleMs)
  timer.unref?.()
  ctx.effect(() => () => clearTimeout(timer))
}

/**
 * Test-only handles. Not part of the plugin contract; the plugin's own surface
 * is `name`, `inject`, `apply`, and the exported analysis helpers above.
 */
export const __test = Object.freeze({ Ledger, Keeper, defaults: DEFAULT_CONFIG })
