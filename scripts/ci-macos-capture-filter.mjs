/** Only these structured fields may reach the CI log or its artifacts. */
import process from 'node:process';
import { createInterface } from 'node:readline';

function pid(value) {
  if (typeof value === 'string' && /^\d{1,10}$/.test(value)) value = Number(value);
  return Number.isInteger(value) && value >= 0 && value <= 0x7fffffff ? value : null;
}

function imageName(path) {
  return typeof path === 'string' ? path.split('/').at(-1) : undefined;
}

function safeName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_. ()-]{0,63}$/.exec(name)?.[0] === name ? name : 'unknown';
}

function signalRecord(sender, senderName, target, signal, targetName) {
  sender = pid(sender);
  target = pid(target);
  signal = pid(signal);
  if (sender === null || target === null || target === 0 || (signal !== 9 && signal !== 15)) return null;
  return `sender=${sender} name=${safeName(senderName)} target=${target} sig=${signal} targetName=${safeName(targetName)}`;
}

function dtraceRecord(line) {
  if (line === 'ready') return line;
  const fields = line.split('\t');
  return fields.length === 5 ? signalRecord(...fields) : null;
}

function esRecord(entry) {
  const signal = entry?.event?.signal;
  return signalRecord(entry?.process?.audit_token?.pid, imageName(entry?.process?.executable?.path),
    signal?.target?.audit_token?.pid, signal?.sig, imageName(signal?.target?.executable?.path));
}

const logProcesses = new Set(['kernel', 'amfid', 'syspolicyd', 'sandboxd', 'runningboardd', 'taskgated', 'launchd', 'ReportCrash']);

function eventKind(message, name) {
  if (/\bjetsam\b/i.test(message)) return 'jetsam';
  if (/\bmemorystatus\b/i.test(message)) return 'memorystatus';
  if (/\bmemory pressure\b/i.test(message)) return 'memory-pressure';
  if (name === 'amfid' || /\bAMFI\b|\bcode sign|signature validation/i.test(message)) return 'AMFI';
  if (name === 'sandboxd' || /\bsandbox\b/i.test(message)) return 'sandbox';
  if (/\b(?:kill(?:ed|ing)?|terminat(?:e|ed|ing|ion)|exit(?:ed)?)\b/i.test(message)) return 'termination';
  if (name === 'syspolicyd' || name === 'taskgated') return 'policy';
  return null;
}

// A log's processID identifies its author, not necessarily the victim. Only
// extract a PID from an explicit target or a recognised termination message.
function targetPid(message) {
  const match = message.match(/\btarget(?:\s+process)?\s+pid\s*[:=]?\s*(\d+)\b/i) ??
    message.match(/\b(?:killing(?:_[a-z_]+\d*)?|killed|terminating|terminated)\s+(?:process\s+|pid\s*[:=]?\s*)(\d+)\b/i) ??
    message.match(/\b(?:killing|killed|terminating|terminated)\s+(?:\(idle\)\s+)?(?:Google )?(?:Chrome|Chromium)(?: Helper)?\s*\[(\d+)\]/i) ??
    message.match(/\bSandbox:\s*(?:Google )?(?:Chrome|Chromium)(?: Helper)?\s*\((\d+)\)/i) ??
    message.match(/\bAMFI:\s*\[pid\s+(\d+)\]/i);
  return pid(match?.[1]);
}

function osRecord(entry) {
  const name = imageName(entry?.processImagePath);
  const timestamp = entry?.timestamp;
  const message = entry?.eventMessage;
  if (!logProcesses.has(name) || typeof message !== 'string' || typeof timestamp !== 'string' ||
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/.exec(timestamp)?.[0] !== timestamp) return null;
  const kind = eventKind(message, name);
  if (kind === null) return null;
  return JSON.stringify({ timestamp, process: name, kind, targetPid: targetPid(message) });
}

const mode = process.argv[2];
if (mode !== 'dtrace' && mode !== 'eslogger' && mode !== 'os') {
  process.exitCode = 2;
} else {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    // Malformed input, including tool diagnostics or partial JSON, is dropped
    // without echoing it or the parser's error text.
    let output;
    try {
      output = mode === 'dtrace' ? dtraceRecord(line) :
        mode === 'eslogger' ? esRecord(JSON.parse(line)) : osRecord(JSON.parse(line));
    } catch { continue; }
    if (output !== null) process.stdout.write(output + '\n');
  }
}
