/**
 * dsh-quick-restart-macos — the Host half.
 *
 * What one press does, in order:
 *
 * 1. Stop the work that is running. Every Session whose turn is active is cancelled through
 *    `sessionController`, and the press waits until none of them reports `running` any more, so a
 *    turn is closed in its own log instead of being cut off by a dying process.
 * 2. Let the app go down in order. The restart helper (restart.sh) sends the desktop main process
 *    SIGTERM; the Host inside it receives an IPC disconnect, which is the path the desktop shell
 *    uses for a normal quit: the plugin tree is disposed, the Session store is closed, then the
 *    process exits.
 * 3. Start the same bundle again through LaunchServices.
 *
 * The press must never take the app down without a way back, and it must never throw into the
 * request. Every route body is wrapped, every step is logged to `<DSH_HOME>/logs/quick-restart-macos.log`
 * (the page is gone by the time the interesting part happens, so the log is the only witness).
 *
 * Deliberate omissions, same as the shipped bundles: no `default` export (the loader unwraps
 * `exports.default ?? exports`, so both shapes would drift apart) and no `Config` export (this
 * half takes no profile configuration).
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-quick-restart-macos'

/** The web server is the only hard requirement: without it there is no button to answer. */
export const inject = ['webServer']

const BASE = '/dsh-quick-restart-macos'
/** How long a press waits for cancelled turns to actually leave `running`. */
const QUIET_MS = 6_000
/** Request bodies here are a few bytes of JSON; anything larger is not a press. */
const BODY_LIMIT = 4_096
/** The helper waits this long before it starts killing, so the page gets its answer first. */
const ANSWER_GRACE_MS = 700

/**
 * Module-level, not per-apply: a replayed injection must not be able to start a second restart on
 * top of one already on its way to the process table.
 */
let pressInFlight = null

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sendJson(res, code, payload) {
  try {
    const text = JSON.stringify(payload)
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(text)
  } catch {
    /* the connection is already gone; the log line is what is left to say */
  }
}

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    try {
      req.on('data', (chunk) => {
        size += chunk.length
        if (size <= limit) chunks.push(chunk)
        else finish()
      })
      req.on('end', finish)
      req.on('error', finish)
      req.on('aborted', finish)
    } catch {
      finish()
    }
  })
}

/** A Cordis service, read the way the shipped bundles do: `ctx.get` first, property second. */
function service(ctx, key) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(key) : undefined
    if (viaGet !== undefined && viaGet !== null) return viaGet
  } catch {
    /* not registered, or the getter threw: the property read below is the fallback */
  }
  return ctx?.[key] ?? null
}

function commandOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const out = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const text = String(out ?? '').trim()
    return text === '' ? null : text
  } catch {
    return null
  }
}

/**
 * The bundle a string points into, if it points into one that exists. Lazy match on the first
 * `.app` boundary: a command line is "bundle, then arguments", so the longest match is the wrong
 * one — greedy matching against a full argv turned the arguments into part of the path.
 */
function bundleIn(text) {
  if (typeof text !== 'string' || text === '') return null
  const match = /^(\/.*?\.app)(?=\/|$)/.exec(text.trim())
  if (match === null) return null
  try {
    return statSync(match[1]).isDirectory() ? match[1] : null
  } catch {
    return null
  }
}

/**
 * One read of the process table: pid, parent, command line. The whole table in a single call, so a
 * candidate can be judged against its parentage rather than by a name that several processes share.
 */
function processTable() {
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], {
      encoding: 'utf8',
      timeout: 2_500,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const rows = []
    for (const line of String(out ?? '').split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      if (match === null) continue
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] })
    }
    return rows
  } catch {
    return []
  }
}

function isAppProcess(row, prefix) {
  if (!row.command.startsWith(prefix)) return false
  // Renderer, GPU and utility processes are the same binary with a role flag; the Host is the same
  // binary running the desktop entry point. Both run the app without being the app.
  if (row.command.includes('--type=')) return false
  if (row.command.includes('dsh-desktop-host')) return false
  return true
}

/**
 * The main process that owns `app`. Preference order: an ancestor of this Host (the parent chain is
 * the truth about who started us), then the process launchd opened, then the oldest candidate.
 */
function mainPidFromTable(app, rows = processTable()) {
  const prefix = `${app}/Contents/MacOS/`
  const candidates = rows.filter((row) => isAppProcess(row, prefix))
  if (candidates.length === 0) return null
  const byPid = new Map(candidates.map((row) => [row.pid, row]))
  const byId = new Map(rows.map((row) => [row.pid, row]))

  let cursor = process.ppid
  const seen = new Set()
  while (Number.isInteger(cursor) && cursor > 1 && !seen.has(cursor)) {
    seen.add(cursor)
    if (byPid.has(cursor)) return cursor
    cursor = byId.get(cursor)?.ppid ?? null
  }

  const launched = candidates.find((row) => row.ppid === 1)
  if (launched !== undefined) return launched.pid
  return candidates.reduce((oldest, row) => (row.pid < oldest.pid ? row : oldest)).pid
}

/**
 * The desktop bundle and the process that owns it. The Host runs as a child of that process (it is
 * started with `ELECTRON_RUN_AS_NODE=1`), so the parent is normally the answer; the process table
 * is the fallback for a parent chain the plugin cannot see.
 */
function desktopTarget() {
  let app = bundleIn(process.env.DSH_DESKTOP_APP ?? '') ?? bundleIn(process.execPath)
  let mainPid = null

  const parentCommand = commandOf(process.ppid)
  // The Host runs as a child of the desktop main process (started with ELECTRON_RUN_AS_NODE=1), so
  // the parent is the answer whenever it is that binary.
  if (parentCommand !== null && parentCommand.includes('/Contents/MacOS/')) {
    const parentBundle = bundleIn(parentCommand)
    if (parentBundle !== null && (app === null || parentBundle === app)) {
      app = parentBundle
      mainPid = process.ppid
    }
  }
  if (app === null) app = bundleIn(parentCommand ?? '')
  if (mainPid === null && app !== null) mainPid = mainPidFromTable(app)
  return { app, mainPid }
}

function logPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'logs', 'quick-restart-macos.log')
}

function helperPath() {
  return join(dirname(fileURLToPath(import.meta.url)), 'restart.sh')
}

export function apply(ctx) {
  const emit = (level, message) => {
    const line = `[dsh-quick-restart-macos] ${message}`
    try {
      const logger = typeof ctx?.logger === 'function' ? ctx.logger(name) : ctx?.logger
      const sink = logger && typeof logger[level] === 'function' ? logger[level] : null
      if (sink !== null) {
        sink.call(logger, line)
        return
      }
    } catch {
      /* fall through to the console */
    }
    try {
      if (level === 'warn' || level === 'error') console.error(line)
      else console.log(line)
    } catch {
      /* nothing left to say it with */
    }
  }
  const log = (message) => emit('info', message)

  const server = (() => {
    try {
      const viaGet = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
      if (viaGet !== undefined && viaGet !== null) return viaGet
    } catch {
      /* fall through */
    }
    return ctx?.webServer ?? null
  })()

  if (server === null || typeof server?.register !== 'function') {
    emit('warn', 'no web server on this Host: the button has nothing to call')
    return
  }

  /** Sessions with an active turn right now, or `null` when the controller cannot be read. */
  async function runningSessionIds() {
    const sessions = service(ctx, 'sessionController')
    if (sessions === null || typeof sessions.list !== 'function') return null
    const value = await sessions.list({}, undefined)
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .filter((item) => item?.running === true && typeof item?.sessionId === 'string')
      .map((item) => item.sessionId)
  }

  /**
   * Stop every active turn and wait for the Host to agree they are gone. A turn that is still
   * `running` when the process dies is a turn whose log ends mid-sentence; a cancelled one ends
   * with its own record, which is what the person finds after the app comes back.
   */
  async function stopRunningWork() {
    const sessions = service(ctx, 'sessionController')
    if (sessions === null || typeof sessions?.list !== 'function' || typeof sessions?.cancel !== 'function') {
      return { supported: false, before: null, cancelled: [], remaining: null }
    }

    let before = []
    try {
      before = (await runningSessionIds()) ?? []
    } catch (error) {
      log(`cannot list Sessions: ${error?.message ?? error}`)
      return { supported: true, before: null, cancelled: [], remaining: null, listError: String(error?.message ?? error) }
    }

    const cancelled = []
    for (const sessionId of before) {
      try {
        const value = await sessions.cancel({ sessionId })
        const accepted = value?.accepted !== false
        cancelled.push({ sessionId, accepted })
        log(`cancel ${sessionId}: ${accepted ? 'accepted' : 'refused'}`)
      } catch (error) {
        const detail = String(error?.message ?? error)
        cancelled.push({ sessionId, accepted: false, detail })
        log(`cancel ${sessionId} failed: ${detail}`)
      }
    }

    const deadline = Date.now() + QUIET_MS
    let remaining = before.length
    while (Date.now() < deadline) {
      try {
        const still = await runningSessionIds()
        remaining = still === null ? 0 : still.length
      } catch {
        remaining = 0
      }
      if (remaining === 0) break
      await sleep(150)
    }
    if (remaining > 0) log(`${remaining} Session(s) still report a running turn after ${QUIET_MS}ms`)
    return { supported: true, before: before.length, cancelled, remaining }
  }

  function startHelper(target) {
    const log = logPath()
    try {
      mkdirSync(dirname(log), { recursive: true })
    } catch {
      /* a missing log directory must not stop the restart */
    }
    // The desktop Host itself runs in Electron's Node mode. macOS "open" also
    // forwards its environment, so none of the launch strategies may inherit it.
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.DSH_DESKTOP_NODE_EXECUTABLE
    const child = spawn(
      '/bin/sh',
      [helperPath(), target.app, String(target.mainPid), String(process.pid), log],
      {
        detached: true,
        stdio: 'ignore',
        cwd: homedir(),
        env,
      },
    )
    // If the helper declines a stale or concurrent request, allow a later press.
    child.once('exit', () => { pressInFlight = null })
    child.once('error', (error) => {
      pressInFlight = null
      emit('error', `restart helper failed to start: ${error?.message ?? error}`)
    })
    if (!child.pid) throw new Error('restart helper did not start')
    child.unref()
    return { pid: child.pid ?? null, log }
  }

  function guard(path, body) {
    return (req, res) => {
      void (async () => {
        try {
          await body(req, res)
        } catch (error) {
          log(`cannot answer ${path}: ${error?.message ?? error}`)
          if (res?.headersSent !== true) sendJson(res, 503, { status: 'error', detail: String(error?.message ?? error) })
          else if (res?.writableEnded !== true) res.end()
        }
      })()
    }
  }

  /** Read-only: what a press would do, and whether this Host can do it at all. */
  async function status(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      return sendJson(res, 405, { status: 'method-not-allowed' })
    }
    const target = desktopTarget()
    let running = null
    try {
      running = await runningSessionIds()
    } catch (error) {
      log(`cannot read running Sessions: ${error?.message ?? error}`)
    }
    sendJson(res, 200, {
      status: 'ok',
      supported: target.app !== null && target.mainPid !== null,
      app: target.app,
      mainPid: target.mainPid,
      hostPid: process.pid,
      running: running === null ? null : running.length,
      restarting: pressInFlight !== null,
      helper: helperPath(),
      log: logPath(),
    })
  }

  /**
   * One press. A dry run only inspects the target and running sessions.
   */
  async function restart(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return sendJson(res, 405, { status: 'method-not-allowed' })
    }
    const url = String(req?.url ?? '')
    const dryRun = url.includes('dryRun=1') || url.includes('dryRun=true')
    await readBody(req, BODY_LIMIT)

    if (pressInFlight !== null) {
      sendJson(res, 202, { status: 'restarting', detail: 'a restart is already on its way', press: pressInFlight })
      return
    }

    const target = desktopTarget()
    if (target.app === null || target.mainPid === null) {
      sendJson(res, 409, {
        status: 'unsupported',
        detail: 'no desktop bundle or main process was found for this Host; the button only restarts the desktop app',
        app: target.app,
        mainPid: target.mainPid,
        hostPid: process.pid,
      })
      return
    }

    if (dryRun) {
      const running = await runningSessionIds()
      const work = { before: running?.length ?? null, cancelled: [], remaining: running?.length ?? null }
      sendJson(res, 200, {
        status: 'dry-run',
        detail: `would send SIGTERM to ${target.mainPid} and reopen ${target.app} after ${ANSWER_GRACE_MS}ms`,
        app: target.app,
        mainPid: target.mainPid,
        hostPid: process.pid,
        work,
        helperExists: existsSync(helperPath()),
        log: logPath(),
      })
      return
    }

    if (!existsSync(helperPath()) || !existsSync(join(target.app, 'Contents/MacOS/DeepSeek Harness'))) {
      return sendJson(res, 503, { status: 'failed', detail: 'restart helper or desktop executable missing' })
    }
    pressInFlight = { phase: 'stopping', startedAt: new Date().toISOString(), app: target.app, mainPid: target.mainPid }
    const work = await stopRunningWork()
    log(`press: cancelled ${work.cancelled.length}/${work.before ?? 0}, remaining ${work.remaining ?? 'unknown'}`)

    // The cancelled turns close their own records; one short beat keeps those writes ahead of the
    // process that owns them going away.
    await sleep(ANSWER_GRACE_MS)

    pressInFlight = { phase: 'spawning', startedAt: new Date().toISOString(), app: target.app, mainPid: target.mainPid }
    let helper = null
    try {
      helper = startHelper(target)
    } catch (error) {
      const detail = String(error?.message ?? error)
      pressInFlight = null
      log(`cannot start the restart helper: ${detail}`)
      sendJson(res, 500, { status: 'failed', detail: `cannot start the restart helper: ${detail}` })
      return
    }
    log(`helper spawned pid=${helper.pid ?? 'unknown'}; app ${target.mainPid} will restart`)
    sendJson(res, 200, {
      status: 'restarting',
      app: target.app,
      mainPid: target.mainPid,
      hostPid: process.pid,
      helperPid: helper.pid,
      log: helper.log,
      work,
    })
  }

  const routes = [
    [`${BASE}/status`, status],
    [`${BASE}/restart`, restart],
  ]

  const disposers = []
  for (const [path, body] of routes) {
    try {
      // Keep the web server's default admission explicitly: only an admitted DSH connection
      // (the app's own page) may read the status or ask for a restart.
      const dispose = server.register({ kind: 'exact', path, handler: guard(path, body), auth: 'required' })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      emit('warn', `cannot answer ${path}: ${error?.message ?? error}`)
    }
  }

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* the server is already gone */
      }
    }
  })

  log(`ready: press posts ${BASE}/restart`)
}
