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
filter=scripts/ci-macos-capture-filter.mjs

# sudo may exec the tracer directly or keep a monitor and child. Resolve the
# actual tracer in that invocation's process tree using only unprivileged ps.
find_tracer() {
  /bin/ps -ax -o pid=,ppid=,comm= 2>/dev/null | awk -v root="$1" -v wanted="$2" '
    $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ {
      parent[$1] = $2
      name[$1] = $3
      sub(/^.*\//, "", name[$1])
    }
    END {
      for (candidate in name) {
        if (name[candidate] != wanted) continue
        current = candidate
        while (current > 1 && (current in parent)) {
          if (current == root) { print candidate; exit }
          if (parent[current] == current) break
          current = parent[current]
        }
      }
    }' 2>/dev/null
}

remember_tracer() {
  local sudo_pid=$1 name=$2 tracer_pid
  for _ in 1 2 3 4 5; do
    tracer_pid=$(find_tracer "$sudo_pid" "$name")
    if [[ "$tracer_pid" =~ ^[1-9][0-9]*$ ]] &&
      printf '%s %s %s\n' "$sudo_pid" "$tracer_pid" "$name" 2>/dev/null > "$pid_file"; then
      return 0
    fi
    sleep 1
  done
  echo "Could not identify the $name process." | tee -a "$status"
  return 1
}

stop_trace() {
  if [[ -f "$pid_file" ]]; then
    local sudo_pid tracer_pid name
    read -r sudo_pid tracer_pid name < "$pid_file"
    if [[ "$sudo_pid" =~ ^[1-9][0-9]*$ && "$tracer_pid" =~ ^[1-9][0-9]*$ &&
          ( "$name" == dtrace || "$name" == eslogger ) ]]; then
      if [[ "$(find_tracer "$sudo_pid" "$name")" == "$tracer_pid" ]]; then
        echo "Stopping $name (pid=$tracer_pid)." | tee -a "$status"
        if ! sudo -n /bin/kill -INT "$tracer_pid" 2>/dev/null; then
          echo "Could not stop $name (pid=$tracer_pid)." | tee -a "$status"
        fi
      else
        echo "System tracer was no longer running (pid=$tracer_pid)." | tee -a "$status"
      fi
    fi
    rm -f "$pid_file"
  fi
}

calibrate() {
  local probe sender_pid target_pid
  probe=$(node -e 'const {spawn} = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], {stdio:"ignore"}); console.log(`${process.pid}:${child.pid}`); child.kill("SIGKILL");' 2>/dev/null)
  sender_pid=${probe%%:*}
  target_pid=${probe##*:}
  if [[ ! "$sender_pid" =~ ^[1-9][0-9]*$ || ! "$target_pid" =~ ^[1-9][0-9]*$ ]]; then
    echo "$1 calibration could not start the test process." | tee -a "$status"
    return 1
  fi
  for _ in 1 2 3 4 5; do
    if grep -Eq "sender=$sender_pid name=.* target=$target_pid sig=9 " "$signals"; then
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
    # The proc provider reports the actual recipient even for a group signal.
    # Filter the five fields before logging and discard all tool stderr.
    # Process substitution keeps $! the PID of the direct sudo invocation.
    sudo -n /usr/sbin/dtrace -q -n '
      dtrace:::BEGIN { printf("ready\n"); }
      proc:::signal-send /args[2] == 9 || args[2] == 15/ {
        printf("%d\t%s\t%d\t%d\t%s\n", pid, execname, args[1]->pr_pid, args[2],
          stringof(args[1]->pr_fname));
      }' 2>/dev/null > >(node "$filter" dtrace 2>/dev/null > "$signals") < /dev/null &
    if remember_tracer "$!" dtrace; then
      for _ in 1 2 3 4 5; do
        grep -q '^ready$' "$signals" && break
        sleep 1
      done
      if calibrate DTrace; then exit 0; fi
    fi
    stop_trace
    # eslogger is shipped with macOS, and may work where DTrace cannot.
    signals="$es_signals"
    : > "$signals"
    sudo -n /usr/bin/eslogger signal 2>/dev/null > >(node "$filter" eslogger 2>/dev/null > "$signals") < /dev/null &
    if remember_tracer "$!" eslogger; then
      sleep 1
      if calibrate Endpoint-Security; then exit 0; fi
    fi
    stop_trace
    echo 'System signal trace unavailable; Node signal calls and OS logs will still be collected.' | tee -a "$status"
    ;;
  finish)
    stop_trace
    # Give a buffered system trace time to flush before reading the file.
    sleep 1
    if [[ "$2" == success ]]; then exit 0; fi
    for file in "$status" "$node_signals" "$dtrace_signals" "$es_signals"; do
      if [[ -f "$file" ]]; then
        echo "::group::$(basename "$file")"
        cat "$file"
        echo '::endgroup::'
      fi
    done
    # A kernel kill may have no userspace sender. Query the entire isolated
    # pass for jetsam, memory pressure, AMFI and sandbox/runner decisions.
    # This runs after the tests so it cannot change browser start timing.
    sudo -n /usr/bin/log show --style ndjson --info --last 30m --predicate '
      (process == "kernel" AND (eventMessage CONTAINS[c] "memorystatus" OR eventMessage CONTAINS[c] "jetsam" OR eventMessage CONTAINS[c] "memory pressure" OR eventMessage CONTAINS[c] "Chrome" OR eventMessage CONTAINS[c] "Chromium")) OR
      ((process == "amfid" OR process == "syspolicyd" OR process == "sandboxd" OR process == "runningboardd" OR process == "taskgated" OR process == "launchd" OR process == "ReportCrash") AND (eventMessage CONTAINS[c] "Chrome" OR eventMessage CONTAINS[c] "Chromium"))' \
      2>/dev/null | node "$filter" os 2>/dev/null | tee "$base-os.log" 2>/dev/null
    query_status=("${PIPESTATUS[@]}")
    if [[ "${query_status[0]}" != 0 || "${query_status[1]}" != 0 || "${query_status[2]}" != 0 ]]; then
      echo 'macOS log query or filtering failed.' | tee -a "$status"
    fi
    ;;
  *) echo 'Expected start or finish.' >&2; exit 2 ;;
esac
