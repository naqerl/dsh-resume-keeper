# resume-keeper

[![tests](https://img.shields.io/badge/tests-21%20passing-brightgreen?style=flat-square)](test)

A DeepSeek Harness bundle that finds the work an exit interrupted and continues it.

```bash
# from a checkout of this repo
plugin_manager install_bundle({ target: "/path/to/dsh-resume-keeper" })   # in DSH, or:
dsh plugin add /path/to/dsh-resume-keeper --profile web
```

DSH keeps sessions, goals, schedules, kanban tasks and memory on disk, but nothing drives
them again after the process dies: an interrupted turn stays interrupted, a half-run
subagent never reports back, a kanban worker that was mid-task never resumes, and a
scheduled delivery that was due while the process was down is delivered once and then
forgotten. `resume-keeper` reads the durable state at startup, decides what a crash
actually interrupted, and continues it with a brief that tells the model to verify real
state instead of blindly re-running side effects.

## What counts as interrupted

The plugin never trusts a status flag; it classifies the tail of every session log and
only acts on conditions that mean "the process stopped while this was in progress":

| Observed state | Decision |
| --- | --- |
| Live agent or live session in this process | never touched |
| Turn never ended (`turn/start` without `turn/end`) | **resume** |
| `turn/end` reason `interrupted` (crash-closed by the log repair) | **resume** |
| `turn/end` reason `aborted` with cause `disposed`, `hook` or `legacy` | **resume** |
| `turn/end` reason `aborted` with cause `user` | report (the human stopped it) |
| `turn/end` reason `aborted` with cause `parent` | report (the parent owns the retry) |
| `turn/end` reason `error`, `blocked`, `max-tokens` | report, leave for the human |
| `turn/end` reason `completed` | not interrupted |
| Interrupted child session (`origin: subagent` / `delegationDepth > 0`) | **resume** unless a live, queued, or soon-to-be-resumed parent still owns the retry; report when `resumeChildren` is false |
| No turn ever started | not interrupted |
| Older than `maxAgeHours`, or `maxAttempts` already spent | skipped |

Because every workflow/tool call (`workflow`, `subagent`, `plugin_manager`, `job_*`,
`schedule_*`, `memory_*`, `kanban_*`) runs inside a session turn, resuming the turn
covers agent runs, subagent runs, workflows, installs, and the planning side of kanban
and memory tooling. Side effects that a resumed turn can complete on its own — the
`To-do → implementation agent` dispatch of a kanban task, a pending plugin install — resume
with it; anything the host must do on its own schedule is reported, never forced.

### Delegated children

A `subagent` / `subagent_fork` / `workflow` child is an ordinary session with its own log,
so an interrupted child can be re-attached and continued like any other turn. The child
yields to its parent while the parent can still re-dispatch it, and is resumed only when
the parent cannot:

* parent live in this process → child `reported` (parent owns the retry);
* parent already queued by an earlier sweep for the same turn → child `reported`;
* parent interrupted and this sweep is about to resume it → child `reported`;
* parent dead, completed, stale, capped, failed, or human-stopped → child **resumed**;
* `resumeChildren: false` → child always `reported` (the old report-only behaviour).

The precedence is computed in one helper (`childPrecedence`) over the durable
`parentSession` chain, and the sweep classifies every session before driving any of them,
so the result never depends on which of parent and child is iterated first. A nested child
walks up the chain until it finds the turn that really runs the work. Child resumes are
marked additively (`child: true` on the unit, `childResumes` in the sweep report), so the
Web chip and `/resume-keeper/api` consumers that predate the field keep working.

## What it does on resume

For each detected session it attaches through the host's session controller (so the
session's agent preset — tools, skills, model — is rebuilt exactly as the session had it)
and queues a continuation message whose source is `resume-keeper`:

```
<resume_after_interrupt>
The DeepSeek Harness process stopped while this turn was still in progress…
- last human request: "…"
- unfinished tool calls (2) — outcome unknown:
  · bash({"command":"pnpm install"}) EFFECTFUL — verify before repeating
  · read({"file_path":"/srv/app/package.json"})
Continue this work from exactly this state. Check the real state of the workspace and any
external system the interrupted calls touched before acting, and never blindly repeat a
write, install, post, payment, or dispatch.
</resume_after_interrupt>
```

Tools are flagged `EFFECTFUL` by capability (shell, write/edit, plugin/package installs,
job and schedule control, memory writes, kanban dispatch, MCP event subscriptions, network
fetches) so the model knows which outcomes it must confirm before repeating.

## Restart vs reload

A crash and a plugin reload look identical from inside the process, so the ledger records a
start fingerprint (`pid` + `startMs` derived from process start time). A new pid is a real
restart: the boot scan resumes. The same pid with a later boot time is a reload, hot-reload
or a second mount: by default it only reports (`onReload: report`), unless you set
`onReload: resume`.

Scope is intentionally narrow: a scan considers only sessions that were still live in the
crashed process, that ran a journalled effectful call, that were created during that
process's lifetime in one of its workspaces, or whose **last event landed inside that
process's lifetime** (`lastEventAt >= previousStart - 60s`). That last rule is what makes a
restart recover work the plugin never observed — including sessions that predate its very
first mount. A profile sharing `DSH_HOME` with others still does not touch their sessions.

One sweep spends a bounded budget: `maxResumes` turns per scan (default 3). A crash that
leaves ten turns open resumes three of them, records the other seven with
`(resume budget 3 spent)`, and leaves them for `resume_keeper` or the next scan — boot must
never turn into a stampede of model turns.

## Control surface

Tool `resume_keeper` (available to agents):

| Action | Effect |
| --- | --- |
| `status` (default) | ledger view: mode, last scan summary, per-session units |
| `scan` | detect now, report only |
| `resume` | attach and continue one session (`sessionId`) or every detected one; a live session or an unresumable tail is refused with the reason instead of being touched |
| `dismiss` | forget one session and its attempt counter |

HTTP API (prefix route, host-auth enforced by the web server):

```
GET  /resume-keeper/api/state    ledger + last scan + live units
GET  /resume-keeper/api/emitter  live resume progress for the sidebar chip
POST /resume-keeper/api/scan     detect now
POST /resume-keeper/api/resume   resume everything detected
```

## Sidebar chip

The bundle ships a Web client half (`client.js`, registered through `dsh.client`) that puts
one chip at the sidebar foot beside Settings — the place the connection indicator uses. It
appears while a boot scan is resuming and stays for `lingerMs` afterwards:

```
● Resuming 1/3     N started / M interrupted, painted in the brand accent
● Resumed  3/3     the finished state, in the success color
```

`N` increments as each continuation is queued; `M` is how many the boot scan classified as
interrupted. The finished chip stays for `lingerMs` (2 min by default) because the browser
is usually still reloading while a fast sweep runs — a 10 s window was invisible in
practice. The chip polls `/resume-keeper/api/emitter`, which is host-auth gated like every
other route. On a monochrome theme the accent falls back to a visible violet so the chip
never disappears into gray. Verified in a headless browser: `Resuming 1/3` → `Resuming 2/3`
→ `Resumed 3/3`, 26 px pill next to Settings.

## Config (patch row)

```yaml
- id: resume-keeper
  name: '@local/dsh-resume-keeper'
  config:
    autoResume: true        # resume on a real restart
    onReload: report        # report | resume — what a reload/hot-reload does
    settleMs: 1500          # let the host finish booting before the first scan
    maxAgeHours: 24         # never resume work older than this
    maxSessions: 400        # scan at most this many stored sessions
    tailEvents: 400         # how much of each log to read
    maxAttempts: 2          # attempts on the same turn; progress forgives them
    maxResumes: 3           # turns one scan may resume (budget per sweep)
    lingerMs: 120000        # how long the chip shows the finished sweep
    attemptWindowHours: 6   # attempts older than this are forgotten
    resumeChildren: true    # resume delegated children no parent can re-dispatch (false = old report-only)
    reportUserAborted: true # keep human-stopped turns visible
    tool: true              # register resume_keeper
    http: true              # register /resume-keeper/api
    dataDir: ~/.dsh/plugin-data/resume-keeper
```

## Ledger

`$DSH_HOME/plugin-data/resume-keeper/state.json`, written atomically (temp file + rename)
through a single write queue:

```json
{
  "version": 1,
  "process": { "pid": 1234, "startMs": 1796840000000, "bootAt": "…", "cwds": ["/srv/app"] },
  "live": { "session-x": { "cwd": "/srv/app", "at": "…" } },
  "calls": { "session-x:call-1": { "session": "session-x", "tool": "bash", "at": "…" } },
  "attempts": { "session-x": { "count": 1, "at": "…" } },
  "units": [{ "sessionId": "session-x", "status": "queued", "action": "resume", "reason": "…" }],
  "lastScan": { "at": "…", "mode": "boot", "units": [] },
  "stats": { "boots": 2, "scans": 3, "resumed": 1, "failed": 0, "skipped": 0 }
}
```

A corrupt or missing ledger is not fatal — session logs remain the source of truth.

A resumed child's unit carries `"child": true`; the last scan's report carries a
`childResumes` counter next to `resumed`. Both are additive: older readers ignore them.

## Tests

```bash
node --test test/unit.mjs test/harness.mjs
```

* `test/unit.mjs` — tail analysis and the full decision table on synthetic event arrays, the
  continuation brief, the ledger's durability/atomicity, and sweep-level child precedence:
  orphaned child resumed, resumable parent resumed exactly once while the child is reported,
  `resumeChildren: false` reported, and human-aborted child never resumed.
* `test/harness.mjs` — the plugin mounted in a real cordis host with the real session store,
  fake host services: proves `resume_keeper` and the HTTP route register, that a crashed
  session is detected and continued through `sessionController.resolveAgent` +
  `agent.followup`, that a live session is never listed or resumed, and that a second boot
  in the same process is treated as a reload and reports instead of resuming twice.

`maxAttempts` bounds attempts on *the same* turn: once the log shows a later turn the
session made progress, the counter is forgiven, so a session that survives many restarts
is not eventually abandoned. Records written before turn tracking are forgiven once.

Real v4 logs cannot be hand-built (the persistence layer validates lifecycle relationships
on read), so the harness uses synthetic tails and live verification against a running
instance covers real logs.

## Live verification (2026-12-09)

Alongside the tests, the bundle was exercised against running hosts:

* **Mounted in the live web profile** — `plugin_manager` installed `@local/dsh-resume-keeper`
  and the composed row appears once in `--dump-config`; the route answers on the real
  server (`GET /resume-keeper/api/state` → `401` from the host auth fence, while unknown
  paths → `404`, so the prefix handler is registered), and the `resume_keeper` tool is
  callable from an agent session (it returned a full `status` view).
* **Reload semantics** — toggling `include:resume-keeper` remounted the plugin in the same
  process: the ledger recorded `mode: "reload"`, `resumeAllowed: false` (`onReload: report`)
  and a scan over the real session logs of this machine (inspected 8, reported 6 child/error
  units, resumed nothing). Sessions that were live in the host were correctly skipped.
* **Boot resume, end to end** — an isolated `DSH_HOME` was seeded with a real session whose
  turn never ended and a ledger claiming a dead process (`pid 111111`). Booting the web app
  there produced `mode: "boot"`, `inspected: 1`, `interrupted: 1`, `resumed: 1`, unit
  `queued — turn 1 never ended (process died mid-turn)`. The continuation turn really ran:
  the resumed agent appended its `resume-keeper` message to the log, called tools against
  the machine, and wrote new assistant turns. That is the crash→restart→continue path the
  plugin exists for, proven on a real log rather than a fixture.
