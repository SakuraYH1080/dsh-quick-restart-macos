/**
 * dsh-quick-restart-macos — the Web half.
 *
 * One button in the Session utility row, immediately right of the refresh control (`dsh-unlag`,
 * order 29). The press is the whole interface: no menu, no dialog.
 *
 * A press has three jobs before it may say anything: get the composer's unsent text written down,
 * tell the Host to stop the running turns and restart the app, and — if the app does not actually
 * go away — say so instead of leaving a button that looks like it did nothing. The page dies on a
 * real restart, so every message here is written for the seconds before that.
 */
window.__ModuleLoader__.load({
  id: 'dsh-quick-restart-macos',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** The Host half answers here; both halves are the same package. */
    const BASE = '/dsh-quick-restart-macos'
    /** How long the pill waits for the app to go down before it admits the press did not land. */
    const VANISH_MS = 9_000
    /** One beat for the composer to write a half-typed line down before the process goes. */
    const DRAFT_GRACE_MS = 260

    const browserLanguage = typeof navigator === 'undefined'
      ? ''
      : String((navigator.languages && navigator.languages[0]) || navigator.language || '')
    const zh = browserLanguage.toLowerCase().indexOf('zh') === 0

    const COPY = zh
      ? {
          label: '快速重启',
          hint: '快速重启：停止正在运行的任务、保存现场，然后退出 DSH 并重新启动',
          saving: '正在保存现场…',
          restarting: '正在重启 DSH…',
          restartingStopped: (count) => `已停止 ${count} 个任务，正在重启 DSH…`,
          unsupported: '只有桌面版可以快速重启',
          failed: '没能开始重启，DSH 仍在运行',
          stillHere: 'DSH 还没有退出，日志见 ~/.dsh/logs/quick-restart-macos.log',
        }
      : {
          label: 'Quick restart',
          hint: 'Quick restart: stop the running turns, save what is here, then quit DSH and start it again',
          saving: 'Saving the current state…',
          restarting: 'Restarting DSH…',
          restartingStopped: (count) => `Stopped ${count} task(s), restarting DSH…`,
          unsupported: 'Quick restart is only available in the desktop app',
          failed: 'The restart did not start; DSH is still running',
          stillHere: 'DSH has not quit yet; see ~/.dsh/logs/quick-restart-macos.log',
        }

    const WRAP_STYLE = { position: 'relative', display: 'inline-flex', alignItems: 'center' }

    const BUTTON_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 28,
      padding: 0,
      border: 'none',
      borderRadius: 6,
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      opacity: 0.75,
    }

    const HOVER_STYLE = {
      ...BUTTON_STYLE,
      opacity: 1,
      background: 'var(--dsh-color-surface-hover, rgba(127,127,127,0.14))',
    }

    const PENDING_STYLE = { ...BUTTON_STYLE, opacity: 0.4, cursor: 'default' }

    const PILL_STYLE = {
      position: 'absolute',
      top: 30,
      right: 0,
      zIndex: 30,
      width: 'max-content',
      maxWidth: 'min(320px, 80vw)',
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsh-color-border, rgba(127,127,127,0.28))',
      background: 'var(--dsh-color-surface, Canvas)',
      boxShadow: '0 6px 18px rgba(0,0,0,0.18)',
      color: 'var(--dsh-color-text, CanvasText)',
      fontSize: 12,
      lineHeight: 1.45,
      textAlign: 'left',
      whiteSpace: 'normal',
    }

    /**
     * Blur the composer and let one frame pass, so an unsent line is written down by the component
     * that owns it before the process holding it goes away. A page that is not painting never
     * answers a frame request, so the wait is bounded as well.
     */
    async function commitDraft() {
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (active !== null && typeof active.blur === 'function') active.blur()
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resolve()
        }
        try {
          requestAnimationFrame(finish)
        } catch {
          finish()
        }
        setTimeout(finish, 250)
      })
    }

    function RestartButton() {
      const [hover, setHover] = useState(false)
      const [pending, setPending] = useState(false)
      const [supported, setSupported] = useState(null)
      const [notice, setNotice] = useState(null)
      const vanishTimer = useRef(null)
      const mounted = useRef(true)

      useEffect(() => {
        mounted.current = true
        let alive = true
        // Whether this Host can restart anything is the Host's own answer: a browser-only profile
        // has no bundle to reopen, and the button must not pretend otherwise.
        fetch(`${BASE}/status`, { cache: 'no-store', credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : null))
          .then((data) => {
            if (!alive || data === null) return
            if (data.supported === false) setSupported(false)
            else setSupported(true)
          })
          .catch(() => {})
        return () => {
          alive = false
          mounted.current = false
          if (vanishTimer.current !== null) {
            clearTimeout(vanishTimer.current)
            vanishTimer.current = null
          }
        }
      }, [])

      const press = useCallback(async () => {
        if (pending) return
        setPending(true)
        setNotice(COPY.saving)
        try {
          await commitDraft()
          await new Promise((resolve) => setTimeout(resolve, DRAFT_GRACE_MS))
          const response = await fetch(`${BASE}/restart`, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'session-header-button', at: Date.now() }),
          })
          const data = await response.json().catch(() => null)
          if (!response.ok || data === null || data.status !== 'restarting') {
            const detail = typeof data?.detail === 'string' && data.detail !== '' ? data.detail : null
            if (!mounted.current) return
            setNotice(response.status === 409 ? COPY.unsupported : detail ?? COPY.failed)
            setPending(false)
            return
          }
          const stopped = Number(data?.work?.cancelled?.length ?? 0)
          if (!mounted.current) return
          setNotice(stopped > 0 ? COPY.restartingStopped(stopped) : COPY.restarting)
          vanishTimer.current = setTimeout(() => {
            vanishTimer.current = null
            if (!mounted.current) return
            setNotice(COPY.stillHere)
            setPending(false)
          }, VANISH_MS)
        } catch (error) {
          if (!mounted.current) return
          setNotice(COPY.failed)
          setPending(false)
        }
      }, [pending])

      if (supported === false) return null

      const style = pending ? PENDING_STYLE : hover ? HOVER_STYLE : BUTTON_STYLE

      return h('span', { style: WRAP_STYLE },
        h('button', {
          type: 'button',
          title: COPY.hint,
          'aria-label': COPY.label,
          'aria-disabled': pending ? 'true' : undefined,
          style,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          onClick: press,
        }, h('svg', {
          viewBox: '0 0 16 16',
          width: 16,
          height: 16,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        // A power glyph, not a second circular arrow: the control next door is the refresh arrow,
        // and two of them side by side is a coin flip for the person reading them.
        h('path', { d: 'M8 2.3v5.5' }),
        h('path', { d: 'M11.7 4.2a5 5 0 1 1-7.4 0' }))),
        notice === null
          ? null
          : h('span', { role: 'status', 'aria-live': 'polite', style: PILL_STYLE }, notice))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'dsh-quick-restart-macos',
          // The refresh control next door registers at 29; anything above it lands to its right.
          order: 30,
          label: () => COPY.label,
        }, RestartButton))
      },
    }
  },
})
