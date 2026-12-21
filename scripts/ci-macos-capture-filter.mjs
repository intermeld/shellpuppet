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

// Match whole names, including the exact shortened forms in Darwin's
// pr_fname. A prefix match could publish a private suffix.
const signalNames = new Set([
  'Google Chrome for Testing', 'Google Chrome for Testing Helper',
  'Google Chrome for Testing Helper (GPU)', 'Google Chrome for Testing Helper (Renderer)',
  'Google Chrome for Testing Helper (Plugin)', 'Google Chrome fo', 'chrome_crashpad_handler', 'chrome_crashpad_',
  'Google Chrome', 'Google Chrome Helper', 'Google Chrome He', 'Chrome Helper',
  'node', 'spawn-helper', 'Runner.Worker', 'Runner.Listener', 'bash', 'sh', 'kill',
  'kernel_task', 'launchd', 'runningboardd', 'sudo', 'dtrace', 'eslogger',
]);

function safeName(name) {
  return signalNames.has(name) ? name : 'unknown';
}

function signalRecord(sender, senderName, target, signal, targetName) {
  sender = pid(sender);
  target = pid(target);
  signal = pid(signal);
  if (sender === null || target === null || target === 0 || (signal !== 9 && signal !== 15)) return null;
  return `sender=${sender} name=${safeName(senderName)} target=${target} sig=${signal} targetName=${safeName(targetName)}`;
}

// A positive selector names one child, -1 any child, zero the caller's
// process group and values below -1 a specific process group.
function waitSelector(value) {
  if (!/^(?:0|-?[1-9]\d{0,9})$/.test(value)) return null;
  const selector = Number(value);
  return selector >= -0x80000000 && selector <= 0x7fffffff ? selector : null;
}

function dtraceRecord(line) {
  if (line === 'ready') return line;
  const fields = line.split('\t');
  if (fields.length === 4 && (fields[0] === 'wait4-entry' || fields[0] === 'wait4-return')) {
    const browser = pid(fields[1]);
    const child = waitSelector(fields[2]);
    if (!browser || child === null || !/^\d{13}$/.test(fields[3])) return null;
    return `${fields[0]} pid=${browser} child=${child} atMs=${fields[3]}`;
  }
  return fields.length === 5 ? signalRecord(...fields) : null;
}

function esRecord(entry) {
  const signal = entry?.event?.signal;
  return signalRecord(entry?.process?.audit_token?.pid, imageName(entry?.process?.executable?.path),
    signal?.target?.audit_token?.pid, signal?.sig, imageName(signal?.target?.executable?.path));
}

const logProcesses = new Set(['kernel', 'amfid', 'securityd', 'syspolicyd', 'sandboxd', 'runningboardd', 'taskgated', 'launchd', 'ReportCrash']);

function eventKind(message, name) {
  if (/\bjetsam\b/i.test(message)) return 'jetsam';
  if (/\bmemorystatus\b/i.test(message)) return 'memorystatus';
  if (/\bmemory pressure\b/i.test(message)) return 'memory-pressure';
  if (name === 'amfid' || /\bAMFI\b|AppleMobileFileIntegrity|\bcode sign|\bcodesigning\b|signature validation|check_signature|text page corruption|security policy would not allow process/i.test(message)) return 'AMFI';
  if (name === 'syspolicyd' || name === 'taskgated' || /AppleSystemPolicy evaluation result:/i.test(message)) return 'policy';
  if (name === 'sandboxd' || /\bsandbox\b/i.test(message)) return 'sandbox';
  if (/\b(?:kill(?:ed|ing)?|terminat(?:e|ed|ing|ion)|exit(?:ed)?)\b/i.test(message)) return 'termination';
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

// The kernel's exec/signature messages may report the would-be executable
// in a different record from the old process image and its PID. Only emit
// known browser/updater names from explicit executable/file references.
const signingExecutables = ['Google Chrome for Testing', 'Google Chrome Canary', 'Google Chrome Beta', 'Google Chrome Dev',
  'Google Chrome Helper (Renderer)', 'Google Chrome Helper (GPU)', 'Google Chrome Helper', 'Google Chrome',
  'Chromium', 'Microsoft Edge', 'Brave Browser', 'Vivaldi', 'GoogleUpdater', 'GoogleSoftwareUpdateAgent', 'ksinstall'];

function signingTargetPid(message) {
  const match = message.match(/\bproc\s+(\d+)\s*:\s*load code signature error\b/i) ??
    message.match(/\bcheck_signature\[\s*pid\s*:\s*(\d+)\]/i) ??
    message.match(/\bAMFI:\s*\[pid\s*[:=]?\s*(\d+)\]/i) ??
    message.match(/\bsecurity policy would not allow process\s*:\s*(\d+)\b/i) ??
    message.match(/\b(?:text page corruption detected|signature validation failed)\s+for pid\s*[:=]?\s*(\d+)\b/i) ??
    message.match(/\bAMFI:\s*[^\r\n]*?\bkilling\s+[^\r\n]*?\(pid\s+(\d+)\)/i) ??
    message.match(/\b(?:CODE SIGNING|AMFI):\s*process\s+(\d+)\s*\[/i);
  return pid(match?.[1]) ?? targetPid(message);
}

function signingExecutable(message) {
  const file = message.match(/\bfor file\s+"([^"\r\n]+)"/i)?.[1] ??
    message.match(/\b(?:CODE SIGNING|AMFI):\s*process\s+\d+\s*\[([^\]\r\n]+)\]/i)?.[1];
  if (file !== undefined) {
    const basename = imageName(file);
    return signingExecutables.includes(basename) ? basename : null;
  }
  const matches = [];
  for (const name of signingExecutables) {
    const suffix = `/Contents/MacOS/${name}`;
    if (message.split(suffix).slice(1).some(tail => /^(?:$|["':,\r\n]| not valid\b| valid\b| is\b| \(pid\b)/i.test(tail))) matches.push(name);
  }
  return matches.length === 1 ? matches[0] : null;
}

function signingDecision(message) {
  if (/\b(?:invalid page|text page corruption)\b/i.test(message)) return 'invalid-page';
  if (/\b(?:killing|killed)\b/i.test(message)) return 'killed';
  if (/\b(?:unsigned code|not signed|missing code signature)\b/i.test(message)) return 'unsigned';
  if (/\b(?:adhoc|ad-hoc) signed\b/i.test(message)) return 'adhoc';
  if (/\b(?:security policy would not allow|denied|denying|rejected)\b/i.test(message)) return 'denied';
  if (/\b(?:code signature validation failed|validating its signature failed|broken signature|invalid code signature|signature on the file is invalid|not valid)\b/i.test(message)) return 'invalid-signature';
  if (/\b(?:load code signature error|check_signature\[|validation of code signature failed|namespace CODESIGNING)\b/i.test(message)) return 'signature-error';
  if (/\b(?:signature validation succeeded|signature is valid|validation successful)\b/i.test(message)) return 'valid';
  return 'unknown';
}

function policyTarget(message) {
  // In a process assessment the paths after the arrow identify the parent
  // and responsible process. Only read the target on the left of the arrow.
  const path = /\bGK process assessment:\s*(.*?)\s+(?:<--|>--)/i.exec(message)?.[1] ??
    /\bGatekeeper assessment rooted at:\s*(.*?)\s*$/i.exec(message)?.[1] ??
    /\bPST:\s*\(path:\s*([^\r\n)]+)\)/i.exec(message)?.[1];
  if (path) {
    const candidate = path.trim();
    const name = signingExecutables.find(name => candidate.endsWith(`/${name}.app`) || candidate.endsWith(`/Contents/MacOS/${name}`));
    if (name) return name;
  }
  const bundleId = /\(bundle_id:\s*(com\.google\.chrome(?:\.for\.testing)?)\)/i.exec(message)?.[1]?.toLowerCase();
  if (bundleId === 'com.google.chrome.for.testing') return 'Google Chrome for Testing';
  if (bundleId === 'com.google.chrome') return 'Google Chrome';
  return null;
}

function policyRecord(message) {
  const target = targetPid(message) ?? pid(/\b(?:Found provenance data on process:\s*TA\([^\r\n)]*\),\s*|Process was already in provenance sandbox, skipping:\s*)(\d+)\b/i.exec(message)?.[1]);
  const evaluation = /\bGK eval - was allowed:\s*([01]),\s*show prompt:\s*([01])/i.exec(message);
  const kernelResult = /\bAppleSystemPolicy evaluation result:\s*(\d{1,9}),\s*(allowed|denied)\b/i.exec(message);
  const scanResult = /\bGK evaluateScanResult:\s*(\d{1,9})\b/i.exec(message);
  let stage = 'unknown';
  let decision = 'unknown';
  if (evaluation) {
    stage = 'evaluation';
    decision = evaluation[2] === '1' ? 'prompt' : evaluation[1] === '1' ? 'allowed' : 'denied';
  } else if (kernelResult || scanResult) {
    stage = 'evaluation';
    if (kernelResult) decision = kernelResult[2].toLowerCase();
  } else if (/\b(?:GK process assessment|Gatekeeper assessment rooted at)\b/i.test(message)) stage = 'assessment-start';
  else if (/\b(?:queueing up scan|starting work for scan|GK performScan)\b/i.test(message)) stage = 'scan-start';
  else if (/\b(?:GK scan complete|scan finished, waking up any waiters)\b/i.test(message)) stage = 'scan-complete';
  else if (/\b(?:looking up ticket|cloudkit record fetch)\b/i.test(message)) stage = 'ticket-lookup';
  else if (/\b(?:ticket not available|completing lookup)\b/i.test(message)) stage = 'ticket-result';
  else if (/\b(?:App gets first launch prompt|showing Gatekeeper prompt)\b/i.test(message)) {
    stage = 'evaluation';
    decision = 'prompt';
  } else if (/\bTerminating process due to Gatekeeper\b/i.test(message)) {
    stage = 'evaluation';
    decision = 'terminated';
  } else if (target !== null && /\bprovenance\b/i.test(message)) stage = 'provenance';
  const targetExecutable = policyTarget(message);
  if (stage === 'unknown' && target === null && targetExecutable === null) return null;
  return { targetPid: target, targetExecutable, stage, decision, resultCode: pid(kernelResult?.[1] ?? scanResult?.[1]) };
}

function signingErrorCode(message) {
  const code = message.match(/\bload code signature error\s+(-?\d{1,10})\b/i)?.[1] ??
    message.match(/\bcheck_signature\[\s*pid\s*:\s*\d+\]\s*:\s*error\s*=\s*(-?\d{1,10})\b/i)?.[1] ??
    message.match(/\bError Domain=(?:AppleMobileFileIntegrityError|NSOSStatusErrorDomain)\s+Code=(-?\d{1,10})\b/)?.[1] ??
    message.match(/\bnamespace CODESIGNING[,\s]+code\s*[:=]?\s*(-?\d{1,10})\b/i)?.[1] ??
    message.match(/\bvalidation of code signature failed through MACF policy:\s*(-?\d{1,10})\b/i)?.[1];
  const value = Number(code);
  return Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff ? value : null;
}

function osRecord(entry) {
  const name = imageName(entry?.processImagePath);
  const timestamp = entry?.timestamp;
  const message = entry?.eventMessage;
  if (!logProcesses.has(name) || typeof message !== 'string' || typeof timestamp !== 'string' ||
      /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/.exec(timestamp)?.[0] !== timestamp) return null;
  const kind = eventKind(message, name);
  if (kind === null) return null;
  if (kind === 'AMFI') return JSON.stringify({ timestamp, process: name, kind, targetPid: signingTargetPid(message),
    targetExecutable: signingExecutable(message), decision: signingDecision(message), errorCode: signingErrorCode(message) });
  if (kind === 'policy') {
    const policy = policyRecord(message);
    return policy ? JSON.stringify({ timestamp, process: name, kind, ...policy }) : null;
  }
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
