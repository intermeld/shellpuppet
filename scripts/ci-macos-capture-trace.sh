#!/usr/bin/env bash
# Only used on the disposable macOS CI runner. The signal probe covers native
# code and other processes as well as Node. Some images restrict DTrace, so
# check delivery of a real signal and try Endpoint Security if necessary.
set -u

base="$RUNNER_TEMP/vitest-macos-capture"
state="$base-tracer"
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
  local sudo_pid name tracer_pid
  for _ in 1 2 3 4 5; do
    if [[ -f "$state/done" ]]; then break; fi
    if [[ -f "$state/invocation" ]]; then
      read -r sudo_pid name < "$state/invocation"
      if [[ "$sudo_pid" =~ ^[1-9][0-9]*$ && ( "$name" == dtrace || "$name" == eslogger ) ]]; then
        tracer_pid=$(find_tracer "$sudo_pid" "$name")
        if [[ "$tracer_pid" =~ ^[1-9][0-9]*$ ]] &&
          printf '%s\n' "$tracer_pid" 2>/dev/null > "$state/target"; then
          return 0
        fi
      fi
    fi
    sleep 1
  done
  echo "Could not identify the $1 process." | tee -a "$status"
  return 1
}

stop_trace() {
  if [[ -d "$state" ]]; then
    # The owner can stop its direct sudo child even if the process walk
    # failed. Keep the state until it confirms that sudo and the filter closed.
    : > "$state/stop"
    local sudo_pid tracer_pid name
    if [[ -f "$state/invocation" && ! -f "$state/done" ]]; then
      read -r sudo_pid name < "$state/invocation"
      if [[ "$sudo_pid" =~ ^[1-9][0-9]*$ && ( "$name" == dtrace || "$name" == eslogger ) ]]; then
        if [[ -f "$state/target" ]]; then
          read -r tracer_pid < "$state/target"
        else
          # Discovery may have failed transiently during preparation.
          tracer_pid=$(find_tracer "$sudo_pid" "$name")
        fi
        if [[ "$tracer_pid" =~ ^[1-9][0-9]*$ ]]; then
          if [[ "$(find_tracer "$sudo_pid" "$name")" == "$tracer_pid" ]]; then
            echo "Stopping $name (pid=$tracer_pid)." | tee -a "$status"
            if ! sudo -n /bin/kill -INT "$tracer_pid" 2>/dev/null; then
              echo "Could not signal $name (pid=$tracer_pid) with sudo." | tee -a "$status"
            fi
          else
            echo "Could not revalidate the $name ancestry (pid=$tracer_pid)." | tee -a "$status"
          fi
        fi
      fi
    fi
    for _ in 1 2 3 4 5 6; do
      if [[ -f "$state/done" ]]; then
        rm -f "$state/invocation" "$state/invocation.tmp" "$state/target" "$state/stop" "$state/done" 2>/dev/null
        rmdir "$state" 2>/dev/null
        echo 'System tracer and filter have exited.' | tee -a "$status"
        return 0
      fi
      sleep 1
    done
    echo 'Tracer exit unconfirmed; retaining its handle and independent deadline.' | tee -a "$status"
    return 1
  fi
}

launch_trace() {
  mkdir "$state" || return 1
  node scripts/ci-macos-capture-monitor.mjs "$state" "$1" "$signals" "${2:-}" > /dev/null 2>&1 < /dev/null &
  remember_tracer "$1"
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

start_dtrace() {
  launch_trace dtrace "$1" || return 1
  # Check immediately and after each sleep, including the last interval.
  local poll
  for poll in 0 1 2 3 4 5; do
    if (( poll > 0 )); then sleep 1; fi
    if [[ -f "$state/done" ]]; then return 1; fi
    if grep -q '^ready$' "$signals"; then
      calibrate DTrace && [[ ! -f "$state/done" ]]
      return $?
    fi
  done
  return 1
}

main() {
case "$1" in
  start)
    : > "$status"
    # A timeout or unexpected preparation failure must also request cleanup.
    trap 'stop_trace || true' EXIT
    trap 'exit 1' TERM INT
    stop_trace || exit 1
    signals="$dtrace_signals"
    : > "$signals"
    : > "$node_signals"
    if start_dtrace with-waits; then
      echo 'DTrace wait4 probes enabled.' | tee -a "$status"
      trap - EXIT
      exit 0
    fi
    echo 'DTrace wait4 probes unavailable.' | tee -a "$status"
    # The filter can still be draining after DTrace exits. Check for BEGIN
    # in the closed log before letting a second invocation overwrite it.
    stop_trace || exit 1
    if ! grep -q '^ready$' "$signals"; then
      if start_dtrace signals-only; then trap - EXIT; exit 0; fi
      stop_trace || exit 1
    fi
    # eslogger is shipped with macOS, and may work where DTrace cannot.
    signals="$es_signals"
    : > "$signals"
    if launch_trace eslogger; then
      sleep 1
      if calibrate Endpoint-Security; then trap - EXIT; exit 0; fi
    fi
    stop_trace || exit 1
    echo 'System signal trace unavailable; Node signal calls and OS logs will still be collected.' | tee -a "$status"
    ;;
  finish)
    local cleanup=0
    stop_trace || cleanup=1
    if [[ "$2" == success || "$2" == skipped ]]; then return "$cleanup"; fi
    echo '::group::macOS capture browser signing'
    node scripts/ci-macos-browser-signing.mjs report 2>/dev/null || echo 'Browser signing report unavailable.'
    echo '::endgroup::'
    for file in "$status" "$node_signals" "$dtrace_signals" "$es_signals" "$RUNNER_TEMP/vitest-macos-capture-hold.jsonl"; do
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
      (process == "kernel" AND (eventMessage CONTAINS[c] "memorystatus" OR eventMessage CONTAINS[c] "jetsam" OR eventMessage CONTAINS[c] "memory pressure" OR eventMessage CONTAINS[c] "Chrome" OR eventMessage CONTAINS[c] "Chromium" OR eventMessage CONTAINS[c] "AMFI" OR eventMessage CONTAINS[c] "AppleMobileFileIntegrity" OR eventMessage CONTAINS[c] "code sign" OR eventMessage CONTAINS[c] "CODESIGNING" OR eventMessage CONTAINS[c] "check_signature" OR eventMessage CONTAINS[c] "Text page corruption" OR eventMessage CONTAINS[c] "Security policy would not allow process" OR eventMessage CONTAINS[c] "AppleSystemPolicy evaluation result")) OR
      process == "amfid" OR process == "syspolicyd" OR process == "taskgated" OR
      ((process == "securityd" OR process == "sandboxd" OR process == "runningboardd" OR process == "launchd" OR process == "ReportCrash") AND (eventMessage CONTAINS[c] "Chrome" OR eventMessage CONTAINS[c] "Chromium" OR eventMessage CONTAINS[c] "code sign" OR eventMessage CONTAINS[c] "CODESIGNING" OR eventMessage CONTAINS[c] "AMFI" OR eventMessage CONTAINS[c] "AppleMobileFileIntegrity"))' \
      2>/dev/null | node "$filter" os 2>/dev/null | tee "$base-os.log" 2>/dev/null
    query_status=("${PIPESTATUS[@]}")
    if [[ "${query_status[0]}" != 0 || "${query_status[1]}" != 0 || "${query_status[2]}" != 0 ]]; then
      echo 'macOS log query or filtering failed.' | tee -a "$status"
    fi
    return "$cleanup"
    ;;
  *) echo 'Expected start or finish.' >&2; exit 2 ;;
esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
