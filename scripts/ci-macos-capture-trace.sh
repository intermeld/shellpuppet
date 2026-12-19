#!/usr/bin/env bash
# Only used on the disposable macOS CI runner. The signal probe covers native
# code and other processes as well as Node. Some images restrict DTrace, so
# check delivery of a real signal and try Endpoint Security if necessary.
set -u

base="$RUNNER_TEMP/vitest-macos-capture"
pid_file="$base-tracer.pid"
status="$base-trace-status.log"
dtrace_signals="$base-dtrace-signals.log"
es_signals="$base-es-signals.log"
node_signals="$base-node.jsonl"

stop_trace() {
  if [[ -f "$pid_file" ]]; then
    local tracer_pid command
    tracer_pid=$(cat "$pid_file")
    if [[ "$tracer_pid" =~ ^[1-9][0-9]*$ ]]; then
      command=$(/bin/ps -p "$tracer_pid" -o comm= | xargs basename 2>/dev/null)
      if [[ "$command" == dtrace || "$command" == eslogger ]]; then
        echo "Stopping $command (pid=$tracer_pid)." | tee -a "$status"
        if ! sudo -n /bin/kill -INT "$tracer_pid" 2>/dev/null; then
          echo "Could not stop $command (pid=$tracer_pid)." | tee -a "$status"
        fi
      else
        echo "System tracer was no longer running (pid=$tracer_pid)." | tee -a "$status"
      fi
    fi
    rm -f "$pid_file"
  fi
}

# The PID file identifies the actual monitor, even if sudo forks. All output
# pipes must be redirected so the monitor can survive the preparation step.
monitor() {
  sudo -n /bin/sh -c 'printf "%s\n" "$$" > "$1"; shift; exec "$@"' sh "$pid_file" "$@"
}

calibrate() {
  local probe sender_pid target_pid
  probe=$(node -e 'const {spawn} = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], {stdio:"ignore"}); console.log(`${process.pid}:${child.pid}`); child.kill("SIGKILL");')
  sender_pid=${probe%%:*}
  target_pid=${probe##*:}
  for _ in 1 2 3 4 5; do
    if [[ "$sender_pid" =~ ^[1-9][0-9]*$ && "$target_pid" =~ ^[1-9][0-9]*$ ]] &&
      grep -Eq "sender=$sender_pid name=.* target=$target_pid sig=9" "$signals"; then
      echo "$1 observed the calibration SIGKILL (sender=$sender_pid target=$target_pid)." | tee -a "$status"
      return 0
    fi
    sleep 1
  done
  echo "$1 did not observe the calibration SIGKILL (sender=$sender_pid target=$target_pid)." | tee -a "$status"
  return 1
}

case "$1" in
  start)
    : > "$status"
    signals="$dtrace_signals"
    : > "$signals"
    : > "$node_signals"
    # Use integer epoch milliseconds, the same clock as the Node trace. The
    # proc provider reports the actual recipient even for a group signal.
    monitor /usr/sbin/dtrace -q -n '
      dtrace:::BEGIN { printf("ready\n"); }
      proc:::signal-send /args[2] == 9 || args[2] == 15/ {
        printf("%lld sender=%d name=%s target=%d sig=%d targetName=%s targetParent=%d targetPgid=%d\n",
          walltimestamp / 1000000, pid, execname, args[1]->pr_pid, args[2],
          stringof(args[1]->pr_fname), args[1]->pr_ppid, args[1]->pr_pgid);
      }
      proc:::signal-send /args[2] == 9/ {
        printf("SIGKILL kernel stack sender=%d target=%d\n", pid, args[1]->pr_pid);
        stack(12);
      }
      proc:::signal-send /args[2] == 9 && execname == "node"/ {
        printf("SIGKILL Node stack sender=%d target=%d\n", pid, args[1]->pr_pid);
        ustack(12);
      }' > "$signals" 2> "$base-dtrace.log" < /dev/null &
    for _ in 1 2 3 4 5; do
      grep -q '^ready$' "$signals" && break
      sleep 1
    done
    if calibrate DTrace; then exit 0; fi
    stop_trace
    # eslogger is shipped with macOS, and may work where DTrace cannot.
    # Filter its records before writing them: no arguments or full paths.
    # jq is part of the hosted macOS image.
    signals="$es_signals"
    : > "$signals"
    monitor /usr/bin/eslogger signal 2> "$base-eslogger.log" < /dev/null |
      jq -r --unbuffered 'select(.event.signal.sig == 9 or .event.signal.sig == 15) |
        "\(.time) sender=\(.process.audit_token.pid) name=\(.process.executable.path | split("/") | last) target=\(.event.signal.target.audit_token.pid) sig=\(.event.signal.sig) targetName=\(.event.signal.target.executable.path | split("/") | last) targetParent=\(.event.signal.target.ppid) targetVersion=\(.event.signal.target.audit_token.pidversion) seq=\(.seq_num)"' \
        > "$signals" 2>> "$base-eslogger.log" &
    sleep 1
    if calibrate Endpoint-Security; then exit 0; fi
    stop_trace
    echo 'System signal trace unavailable; Node signal calls and OS logs will still be collected.' | tee -a "$status"
    ;;
  finish)
    stop_trace
    # Give a buffered system trace time to flush before reading the file.
    sleep 1
    if [[ "$2" == success ]]; then exit 0; fi
    for file in "$status" "$node_signals" "$dtrace_signals" "$es_signals" "$base-dtrace.log" "$base-eslogger.log"; do
      if [[ -f "$file" ]]; then
        echo "::group::$(basename "$file")"
        cat "$file"
        echo '::endgroup::'
      fi
    done
    # A kernel kill may have no userspace sender. Query the entire isolated
    # pass for jetsam, memory pressure, AMFI and sandbox/runner decisions.
    # This runs after the tests so it cannot change browser start timing.
    sudo -n /usr/bin/log show --style compact --info --last 30m --predicate '
      (process == "kernel" AND (eventMessage CONTAINS[c] "memorystatus" OR eventMessage CONTAINS[c] "jetsam" OR eventMessage CONTAINS[c] "memory pressure" OR eventMessage CONTAINS[c] "Chrome" OR eventMessage CONTAINS[c] "Chromium")) OR
      ((process == "amfid" OR process == "syspolicyd" OR process == "sandboxd" OR process == "runningboardd" OR process == "taskgated" OR process == "launchd" OR process == "ReportCrash") AND (eventMessage CONTAINS[c] "Chrome" OR eventMessage CONTAINS[c] "Chromium"))' \
      2>&1 | tee "$base-os.log"
    ;;
  *) echo 'Expected start or finish.' >&2; exit 2 ;;
esac
