/**
 * Resume Keeper Web client: one sidebar chip that shows resume progress the way
 * the connection indicator does, but in the brand accent: a dot, "Resuming", and
 * an `N/M` counter where N grows with every resume started and M is what the boot
 * scan found interrupted. Reads `/resume-keeper/api/emitter` (host-auth gated).
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-resume-keeper',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    /** How often the chip refreshes while it is mounted. */
    const POLL_MS = 1200
    /** How long the finished count stays visible before the chip disappears. */
    /** Fallback until the host reports its configured chip linger. */
    const DEFAULT_LINGER_MS = 120_000

    const CSS = `
.rk-chip{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border-radius:999px;font-size:11.5px;line-height:1;font-weight:600;letter-spacing:.01em;white-space:nowrap;cursor:default;user-select:none;color:var(--rk-accent,#7c5cff);background:color-mix(in srgb,var(--rk-accent,#7c5cff) 14%,transparent);border:1px solid color-mix(in srgb,var(--rk-accent,#7c5cff) 36%,transparent)}
.rk-chip-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:0 0 auto}
.rk-chip-live .rk-chip-dot{animation:rk-pulse 1.1s ease-in-out infinite}
.rk-chip-count{font-variant-numeric:tabular-nums;opacity:.85}
.rk-chip-done{color:var(--dsw-alias-state-success-primary,#16a34a);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 30%,transparent)}
@keyframes rk-pulse{0%,100%{opacity:.35}50%{opacity:1}}
`

    /** Inject the chip stylesheet once per document. */
    function ensureStyle() {
      if (document.getElementById('rk-chip-style') !== null) return
      const style = document.createElement('style')
      style.id = 'rk-chip-style'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /**
     * The accent the chip paints with: the theme's brand color when it is
     * actually chromatic, otherwise a visible violet, so the chip never
     * disappears into a monochrome theme's gray.
     * @returns a CSS color.
     */
    function accentColor() {
      try {
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--dsw-alias-brand-primary').trim()
        const hex = /^#([0-9a-f]{6})$/i.exec(raw)
        if (hex !== null) {
          const n = Number.parseInt(hex[1], 16)
          const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
          if (Math.max(...rgb) - Math.min(...rgb) >= 24) return raw
        }
      } catch {
        // Fall through to the default accent.
      }
      return '#7c5cff'
    }

    /**
     * Read the emitter snapshot from the host.
     * @returns the snapshot, or undefined when the route is unavailable.
     */
    async function readState() {
      const res = await fetch('/resume-keeper/api/emitter', {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!res.ok) throw new Error(`resume-keeper emitter: ${res.status}`)
      return res.json()
    }

    /**
     * The chip. Hidden while nothing is resuming and during the linger window it
     * shows the final `N/M`, so a fast resume is still visible for a moment.
     */
    function ResumeChip() {
      const [state, setState] = useState(undefined)
      useEffect(() => {
        let alive = true
        let timer
        const tick = async () => {
          try {
            const next = await readState()
            if (alive) setState(next)
          } catch {
            // The host may not be up yet; the next poll retries.
          } finally {
            if (alive) timer = setTimeout(tick, POLL_MS)
          }
        }
        void tick()
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [])

      const running = state?.phase === 'running'
      const started = state?.started ?? 0
      const total = Math.max(state?.total ?? 0, started)
      const finishedAt = state?.finishedAt === undefined ? Number.NaN : Date.parse(state.finishedAt)
      const lingerMs = Number.isFinite(state?.lingerMs) && state.lingerMs >= 0 ? state.lingerMs : DEFAULT_LINGER_MS
      const recent = Number.isFinite(finishedAt) && Date.now() - finishedAt < lingerMs
      const visible = running || (recent && started > 0)
      if (!visible) return null

      const accent = accentColor()
      const done = !running && recent
      const label = done ? 'Resumed' : 'Resuming'
      const title = running
        ? `Resume Keeper: continuing ${started} of ${total} interrupted turn${total === 1 ? '' : 's'}`
        : `Resume Keeper: ${started} of ${total} interrupted turn${total === 1 ? '' : 's'} continued`
      return h(
        'span',
        {
          className: `rk-chip${running ? ' rk-chip-live' : ''}${done ? ' rk-chip-done' : ''}`,
          style: done ? undefined : { '--rk-accent': accent },
          title,
          'data-resume-keeper': 'chip',
          'aria-live': 'polite',
        },
        h('span', { className: 'rk-chip-dot' }),
        h('span', null, label),
        h('span', { className: 'rk-chip-count' }, `${started}/${total}`),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle()
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'resume-keeper-chip',
          order: 20,
          label: () => 'Resume Keeper',
        }, ResumeChip))
      },
    }
  },
})
