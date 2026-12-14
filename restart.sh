#!/bin/sh
# dsh-quick-restart-macos — the part that survives the app it is restarting.
#
# Spawned detached by the Host half, so it keeps running when the Host (its own parent) exits.
#
#   $1  the desktop bundle, e.g. /Applications/DeepSeek Harness.app
#   $2  the pid of that bundle's main process
#   $3  the pid of the Host that spawned this script (a child of $2)
#   $4  log file, already created by the Host
#
# Order matters:
#   1. wait, so the page receives its answer before anything disappears
#   2. SIGTERM the main process — the Host sees its IPC channel close and runs the same orderly
#      shutdown a normal quit uses (agent turns already cancelled, plugin tree disposed)
#   3. only if that stalls, escalate; a stale Host must not survive next to the new instance
#   4. reopen the bundle and confirm that a *new main process survives* — `open` returning 0, or a
#      pid appearing for a moment, proves nothing (a relaunch that dies on the single-instance lock
#      looks exactly like a relaunch that worked, in the first second).

set -u

# Also support an already running Host that still passes its full environment.
# Both /usr/bin/open and direct exec would otherwise launch a headless Node
# interpreter, which exits successfully on EOF without ever opening a window.
unset ELECTRON_RUN_AS_NODE DSH_DESKTOP_NODE_EXECUTABLE DSH_QUICK_RESTART

APP=${1:-}
MAIN=${2:-}
HOST=${3:-}
LOG=${4:-/tmp/dsh-quick-restart-macos.log}

BIN="$APP/Contents/MacOS/DeepSeek Harness"

# Everything this script says goes to the log: it has no terminal of its own.
exec >>"$LOG" 2>&1

say() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

alive() {
  kill -0 "$1" 2>/dev/null
}

# wait_gone <pid> <seconds> — 0 when the process is gone within the budget.
wait_gone() {
  pid=$1
  budget=$(( $2 * 10 ))
  i=0
  while alive "$pid" && [ "$i" -lt "$budget" ]; do
    sleep 0.1
    i=$((i + 1))
  done
  ! alive "$pid"
}

# cmdline_of <pid> — the full argv of a process, one string.
cmdline_of() {
  ps -o command= -p "$1" 2>/dev/null | sed -e 's/[[:space:]]*$//'
}

# is_main <pid> — 0 when that pid runs this bundle's binary *with no arguments at all*.
# That is the shape LaunchServices launches (the Dock icon, `open`); every Host, renderer and
# helper carries flags, and a dying leftover child can therefore never pass for a fresh instance.
is_main() {
  [ -n "$1" ] || return 1
  c=$(cmdline_of "$1") || return 1
  [ "$c" = "$BIN" ]
}

# still_ours <pid> — 0 while that pid runs this bundle's binary under any entry point. A pid is a
# number that can be handed to another process; the command line is what makes it this app.
still_ours() {
  [ -n "$1" ] || return 1
  c=$(cmdline_of "$1") || return 1
  case "$c" in
    "$APP/Contents/MacOS/"*) return 0 ;;
  esac
  return 1
}

# find_main [exclude-pid] — sets NEW to a live main process (preferring the one launchd owns),
# 0 when there is one. No output on stdout: this script's stdout is the log file.
find_main() {
  ex=${1:-}
  NEW=
  fallback=
  for pid in $(ps -axo pid=,command= 2>/dev/null | awk -v p="$APP/" 'index($0, p) > 0 { print $1 }'); do
    [ "$pid" = "$ex" ] && continue
    is_main "$pid" || continue
    if [ "$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')" = "1" ]; then
      NEW=$pid
      return 0
    fi
    [ -z "$fallback" ] && fallback=$pid
  done
  if [ -n "$fallback" ]; then
    NEW=$fallback
    return 0
  fi
  return 1
}

# wait_survive <seconds> — wait for a main to appear, then require it to still be there 2.5s later.
wait_survive() {
  budget=$(( $1 * 4 ))
  i=0
  hit=
  while [ "$i" -lt "$budget" ]; do
    if find_main "$MAIN"; then
      hit=$NEW
      break
    fi
    sleep 0.25
    i=$((i + 1))
  done
  if [ -z "$hit" ]; then
    return 1
  fi
  sleep 2.5
  if ! is_main "$hit"; then
    say "  pid $hit appeared and then went away again (launch did not stick)"
    return 1
  fi
  NEW=$hit
  return 0
}

# LaunchServices keeps an instance registered for a moment after it exits; an `open` that lands in
# that window is swallowed. Gate on "no *live* instance registered" instead of sleeping blindly.
BID=$(defaults read "$APP/Contents/Info" CFBundleIdentifier 2>/dev/null || true)

ls_pid() {
  [ -n "${BID:-}" ] || return 1
  lsappinfo info -only pid "$BID" 2>/dev/null \
    | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*/\1/p' \
    | head -1
}

wait_ls_clear() {
  budget=$(( $1 * 4 ))
  i=0
  while [ "$i" -lt "$budget" ]; do
    p=$(ls_pid)
    if [ -z "$p" ] || ! alive "$p"; then
      return 0
    fi
    sleep 0.25
    i=$((i + 1))
  done
  return 1
}

# launch_and_verify <label> <command…> — run one launch strategy and hold it to "a main survives".
launch_and_verify() {
  label=$1
  shift
  if find_main "$MAIN"; then
    strategy=existing
    say "found an existing main=$NEW before $label; skipping duplicate launch"
    return 0
  fi
  strategy=$label
  say "launch attempt: $label"
  "$@" >/dev/null 2>&1
  rc=$?
  [ "$rc" -ne 0 ] && say "  $label exited with status $rc"
  wait_survive 9
}

# exec_direct — the bundle binary started by hand. It has to go to the background: run in the
# foreground it would hold this script until it was over, which is the one thing the survival test
# needs to observe.
exec_direct() {
  nohup "$BIN" >/dev/null 2>&1 &
}

if [ -z "$APP" ] || [ -z "$MAIN" ]; then
  say "refused: need a bundle path and a main pid (got app='$APP' pid='$MAIN')"
  exit 2
fi

if [ ! -x "$BIN" ] || [ ! -x /usr/bin/open ]; then
  say "refused: desktop executable or macOS launcher missing"
  exit 3
fi

# Two presses in a row must not race each other into two kills and two launches.
LOCK="${DSH_HOME:-$HOME/.dsh}/quick-restart-macos.lock"
if [ -e "$LOCK" ]; then
  other=$(cat "$LOCK" 2>/dev/null || true)
  if [ -n "$other" ] && alive "$other"; then
    say "refused: a restart (helper $other) is already in flight"
    exit 5
  fi
  rm -f "$LOCK" 2>/dev/null || true
fi
if (set -C; printf '%s\n' "$$" >"$LOCK") 2>/dev/null; then
  trap 'rm -f "$LOCK" 2>/dev/null || true' EXIT
  trap 'exit 5' INT TERM HUP
else
  say "refused: cannot acquire restart lock"
  exit 5
fi

say "=== restart begin app=$APP main=$MAIN host=$HOST helper=$$"

# 1. The press is still on the wire.
sleep 0.7

# Never let a stale helper act on another instance or launch an app on its own.
if ! still_ours "$MAIN" || ! still_ours "$HOST" ||
   [ "$(ps -p "$HOST" -o ppid= 2>/dev/null | tr -d ' ')" != "$MAIN" ]; then
  say "refused: original desktop and Host are no longer a pair"
  exit 6
fi

# 2. Orderly quit — of the app, only if that pid is still the app.
if still_ours "$MAIN"; then
  kill -TERM "$MAIN" 2>/dev/null
  if wait_gone "$MAIN" 12; then
    say "main exited on SIGTERM"
  else
    if still_ours "$MAIN"; then
      say "main did not exit in 12s; escalating to SIGKILL"
      kill -KILL "$MAIN" 2>/dev/null
      wait_gone "$MAIN" 3 || say "main is still present after SIGKILL"
    else
      say "main exited while the escalation was being decided"
    fi
  fi
else
  say "main $MAIN is no longer this bundle's process; nothing to stop"
fi

# 3. The Host follows its parent, but a stalled dispose leaves it behind and a second Host on the
#    next start is worse than a hard stop here.
if [ -n "$HOST" ] && alive "$HOST"; then
  say "host $HOST is still alive after the main exited; waiting for it to follow"
  if wait_gone "$HOST" 8; then
    say "host exited"
  else
    still_ours "$HOST" || exit 6
    kill -TERM "$HOST" 2>/dev/null
    if wait_gone "$HOST" 3; then
      say "host stopped on SIGTERM"
    else
      still_ours "$HOST" || exit 6
      kill -KILL "$HOST" 2>/dev/null
      say "host killed"
    fi
  fi
fi

if [ ! -d "$APP" ]; then
  say "cannot reopen: bundle missing at $APP"
  exit 3
fi

# 4. Never remove Electron's own singleton files. The user may have
# relaunched the app during shutdown; recheck before every fallback.
if still_ours "$MAIN"; then
  say "original process is still present; refusing a duplicate launch"
  exit 6
fi
if ! find_main "$MAIN"; then
  wait_ls_clear 6 || say "LaunchServices registration has not cleared"
fi

# 5. Try a fresh LaunchServices instance first. Each fallback is bounded.
if ! launch_and_verify "open -n" /usr/bin/open -n "$APP" &&
   ! launch_and_verify "open" /usr/bin/open "$APP" &&
   ! launch_and_verify "direct exec" exec_direct; then
  say "no launch strategy produced a surviving main; the bundle has to be started by hand"
  exit 4
fi

# 6. A surviving PID alone does not prove we launched the desktop. Require
# the actual desktop Host and a renderer under this main before logging success.
i=0
while [ "$i" -lt 80 ]; do
  if ! is_main "$NEW"; then
    say "failed: main=$NEW exited before desktop startup completed"
    exit 4
  fi
  if ps -axww -o ppid=,command= 2>/dev/null | awk -v m="$NEW" '
    $1 == m && index($0, "/dsh-desktop-host/lib/index.js") { host = 1 }
    $1 == m && index($0, "--type=renderer") { renderer = 1 }
    END { exit (host && renderer) ? 0 : 1 }
  '; then
    say "=== done ok strategy='$strategy'; main=$NEW desktop Host and renderer up"
    exit 0
  fi
  sleep 0.25
  i=$((i + 1))
done
say "failed: main=$NEW still running but Host or renderer missing after 20s"
exit 4
