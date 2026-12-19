/** Read only the public-safe version and signing status of a capture browser. */
import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout as scheduleTimeout } from 'node:timers';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const browserNames = new Set(['Google Chrome', 'Google Chrome for Testing', 'Google Chrome Canary',
  'Google Chrome Beta', 'Google Chrome Dev', 'Chromium', 'Microsoft Edge', 'Brave Browser', 'Vivaldi']);

export function macBrowserBundle(executable) {
  if (typeof executable !== 'string' || !executable.startsWith('/')) return null;
  const name = posix.basename(executable);
  const suffix = `/${name}.app/Contents/MacOS/${name}`;
  if (!browserNames.has(name) || !executable.endsWith(suffix)) return null;
  return { name, bundle: executable.slice(0, -`/Contents/MacOS/${name}`.length) };
}

export function runTool(command, args, maxBuffer = 16_384) {
  return new Promise(done => {
    execFile(command, args, { encoding: 'utf8', timeout: 7_000, killSignal: 'SIGKILL', maxBuffer }, (error, stdout, stderr) => {
      // The caller projects both streams through fixed allowlists in memory.
      // Never retain the Error message, command arguments or raw tool output.
      const exitCode = error === null ? 0 : Number.isInteger(error.code) ? error.code : null;
      done({ exitCode, state: exitCode !== null ? 'exited' : error?.killed || error?.signal ? 'interrupted' : 'unavailable', stdout, stderr });
    });
  });
}

function verification(result) {
  const exitCode = Number.isInteger(result.exitCode) && result.exitCode >= 0 && result.exitCode <= 255 ? result.exitCode : null;
  return { exitCode, state: exitCode !== null ? 'exited' : result.state === 'interrupted' ? 'interrupted' : 'unavailable' };
}

function numericVersion(value) {
  return typeof value === 'string' && /^\d{1,4}(?:\.\d{1,5}){1,3}$/.exec(value)?.[0] === value ? value : null;
}

const signingReasons = ['valid', 'unsigned', 'invalid-signature', 'invalid-resource', 'missing-resource',
  'invalid-info-plist', 'invalid-bundle', 'untrusted', 'no-valid-architectures', 'requirement-failed', 'other-failure', 'unavailable'];
const signatureTypes = ['adhoc', 'developer-id', 'certificate', 'unsigned', 'unknown'];
const quarantineStates = ['present', 'absent', 'unknown'];

function signingReason(result) {
  if (result.exitCode === 0) return 'valid';
  if (!Number.isInteger(result.exitCode)) return 'unavailable';
  const message = result.stderr ?? '';
  if (/code object is not signed at all/i.test(message)) return 'unsigned';
  if (/a sealed resource is missing or invalid|resource fork, Finder information, or similar detritus|unsealed contents/i.test(message)) return 'invalid-resource';
  if (/resource envelope is obsolete|no sealed resources|code has no resources but signature indicates/i.test(message)) return 'missing-resource';
  if (/Info\.plist.*(?:invalid|not bound)|invalid.*Info\.plist/i.test(message)) return 'invalid-info-plist';
  if (/bundle format unrecognized, invalid, or unsuitable|bundle format unrecognised, invalid, or unsuitable/i.test(message)) return 'invalid-bundle';
  if (/CSSMERR_TP_NOT_TRUSTED|certificate.*(?:not trusted|revoked|expired)/i.test(message)) return 'untrusted';
  if (/no suitable image|no valid architectures/i.test(message)) return 'no-valid-architectures';
  if (/does not satisfy.*requirement/i.test(message)) return 'requirement-failed';
  if (/invalid signature|signature.*(?:invalid|modified)|code or signature have been modified/i.test(message)) return 'invalid-signature';
  return 'other-failure';
}

function signatureType(result) {
  const message = result.stderr ?? '';
  if (result.exitCode !== 0) return /code object is not signed at all/i.test(message) ? 'unsigned' : 'unknown';
  if (/^Signature=adhoc\s*$/m.test(message) || /^CodeDirectory .*\bflags=0x[\da-f]+\([^\r\n)]*\badhoc\b/im.test(message)) return 'adhoc';
  if (/^Authority=Developer ID Application:/m.test(message)) return 'developer-id';
  return /^Authority=.+$/m.test(message) ? 'certificate' : 'unknown';
}

function quarantine(result) {
  if (result.exitCode !== 0 || typeof result.stdout !== 'string') return 'unknown';
  return result.stdout.split(/\r?\n/).includes('com.apple.quarantine') ? 'present' : 'absent';
}

function signingDetails(verify, display, attributes) {
  return { ...verification(verify), reason: signingReason(verify), type: signatureType(display), quarantine: quarantine(attributes) };
}

export async function inspectBrowserSigning(executable, run = runTool) {
  const browser = macBrowserBundle(executable);
  if (!browser) return { executable: null, bundleVersion: null, executableSignature: null, bundleSignature: null, codeOnlySignature: null, bundleTreeQuarantine: 'unknown' };
  // Read the plist instead of executing the potentially invalid browser.
  // Check the main image and the complete bundle independently and promptly.
  const [version, image, bundle, imageDisplay, bundleDisplay, imageAttributes, bundleAttributes, codeOnly, recursiveAttributes] = await Promise.all([
    run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', posix.join(browser.bundle, 'Contents', 'Info.plist')]),
    run('/usr/bin/codesign', ['--verify', '--strict', executable]),
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', browser.bundle]),
    run('/usr/bin/codesign', ['--display', '--verbose=4', executable]),
    run('/usr/bin/codesign', ['--display', '--verbose=4', browser.bundle]),
    // List only the names of attributes, so quarantine metadata is never read.
    run('/usr/bin/xattr', [executable]),
    run('/usr/bin/xattr', [browser.bundle]),
    // Linker-signed Mach-O code can be intact even without a bundle resource
    // seal. Compare the strict result to verification of the code alone.
    run('/usr/bin/codesign', ['--verify', '--strict', '--ignore-resources', executable]),
    run('/usr/bin/xattr', ['-r', browser.bundle], 262_144),
  ]);
  const raw = typeof version.stdout === 'string' ? version.stdout.trim() : '';
  const bundleVersion = version.exitCode === 0 ? numericVersion(raw) : null;
  return { executable: browser.name, bundleVersion, executableSignature: signingDetails(image, imageDisplay, imageAttributes),
    bundleSignature: signingDetails(bundle, bundleDisplay, bundleAttributes),
    codeOnlySignature: { ...verification(codeOnly), reason: signingReason(codeOnly) },
    bundleTreeQuarantine: /(?:^|: )com\.apple\.quarantine\r?$/m.test(recursiveAttributes.stdout ?? '') ? 'present' :
      recursiveAttributes.exitCode === 0 ? 'absent' : 'unknown' };
}

export async function assessBrowser(executable, run = runTool) {
  const browser = macBrowserBundle(executable);
  if (!browser) return { executable: null, assessment: null };
  const result = await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=2', browser.bundle]);
  const message = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const source = /^source=(Notarized Developer ID|Developer ID|Unnotarized Developer ID|Mac App Store|No Matching Rule)\s*$/m.exec(message)?.[1];
  const decision = result.exitCode === 0 ? 'accepted' : result.exitCode === 3 ? 'rejected' : 'unavailable';
  return { executable: browser.name, assessment: { ...verification(result), decision, source: source ?? null } };
}

async function recordSigning(log, executable, context) {
  const checkedAtMs = Date.now();
  const inspection = inspectBrowserSigning(executable).catch(() => ({ executable: macBrowserBundle(executable)?.name ?? null,
    bundleVersion: null, executableSignature: null, bundleSignature: null, codeOnlySignature: null, bundleTreeQuarantine: 'unknown' }));
  if (context.phase === 'capture-exit') await appendFile(log, JSON.stringify({ ...context, phase: 'capture-inspection-start', checkedAtMs,
    executable: macBrowserBundle(executable)?.name ?? null }) + '\n');
  const result = await inspection;
  const entry = { ...context, checkedAtMs, finishedAtMs: Date.now(), ...result };
  const line = JSON.stringify(entry) + '\n';
  await appendFile(log, line);
  if (context.phase === 'isolated-start') process.stdout.write(line);
}

async function readRecords(file) {
  try {
    const data = await readFile(file, 'utf8');
    return data.split('\n').flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch { return []; }
}

function publicSigningRecord(record) {
  if (!['isolated-start', 'capture-inspection-start', 'capture-exit'].includes(record?.phase)) return null;
  const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const context = { phase: record.phase, observedAtMs: number(record.observedAtMs), checkedAtMs: number(record.checkedAtMs),
    executable: browserNames.has(record.executable) ? record.executable : null };
  if (record.phase !== 'isolated-start') Object.assign(context, { pid: number(record.pid),
    trigger: ['SIGKILL', 'no-endpoint', 'spawn-failed'].includes(record.trigger) ? record.trigger : 'unknown' });
  if (record.phase === 'capture-inspection-start') return context;
  const details = signature => signature ? { ...verification(signature),
    reason: signingReasons.includes(signature.reason) ? signature.reason : 'unavailable',
    type: signatureTypes.includes(signature.type) ? signature.type : 'unknown',
    quarantine: quarantineStates.includes(signature.quarantine) ? signature.quarantine : 'unknown' } : null;
  return { ...context, finishedAtMs: number(record.finishedAtMs), bundleVersion: numericVersion(record.bundleVersion),
    executableSignature: details(record.executableSignature), bundleSignature: details(record.bundleSignature),
    codeOnlySignature: record.codeOnlySignature ? { ...verification(record.codeOnlySignature),
      reason: signingReasons.includes(record.codeOnlySignature.reason) ? record.codeOnlySignature.reason : 'unavailable' } : null,
    bundleTreeQuarantine: quarantineStates.includes(record.bundleTreeQuarantine) ? record.bundleTreeQuarantine : 'unknown' };
}

// A failure-side inspection runs independently of the exiting test worker.
// Give it time to finish before the report/artifact upload, without waiting
// for an unconfirmed diagnostic indefinitely.
async function reportSigning(log, nodeLog) {
  const nodeRecords = await readRecords(nodeLog);
  const requests = nodeRecords.filter(record => record?.event === 'capture signing requested');
  const key = record => `${record.pid}:${record.observedAtMs}`;
  const unavailable = new Set(nodeRecords.filter(record => record?.event === 'capture signing unavailable').map(key));
  const deadline = Date.now() + 12_000;
  let records = await readRecords(log);
  const pending = () => [...requests, ...records.filter(record => record?.phase === 'capture-inspection-start')]
    .some(request => !unavailable.has(key(request)) && !records.some(record => record?.phase === 'capture-exit' && key(record) === key(request)));
  while (Date.now() < deadline && pending()) {
    await setTimeout(250);
    records = await readRecords(log);
  }
  for (const record of records) {
    const safe = publicSigningRecord(record);
    if (safe !== null) process.stdout.write(JSON.stringify(safe) + '\n');
  }
  if (unavailable.size > 0) process.stdout.write('A browser signing inspection could not start.\n');
  if (pending()) {
    process.stdout.write('A browser signing inspection did not finish within its reporting budget.\n');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'start') {
      const { findBrowser } = await import('../dist/daemon/viewerLauncher.js');
      const observedAtMs = Date.now();
      await recordSigning(join(process.env.RUNNER_TEMP, 'vitest-macos-capture-signing.jsonl'),
        await findBrowser(), { phase: 'isolated-start', observedAtMs });
    } else if (process.argv[2] === 'failure') {
      const [, , , log, executable, childPid, time, trigger] = process.argv;
      // Each tool times out after seven seconds. Also bound this detached
      // diagnostic process if its own output operation stalls.
      const limit = scheduleTimeout(() => process.exit(1), 10_000);
      limit.unref();
      try {
        await recordSigning(log, executable, { phase: 'capture-exit', pid: Number(childPid) || null,
          observedAtMs: Number(time), trigger: ['SIGKILL', 'no-endpoint', 'spawn-failed'].includes(trigger) ? trigger : 'unknown' });
      } finally { clearTimeout(limit); }
    } else if (process.argv[2] === 'report') {
      await reportSigning(join(process.env.RUNNER_TEMP, 'vitest-macos-capture-signing.jsonl'),
        join(process.env.RUNNER_TEMP, 'vitest-macos-capture-node.jsonl'));
    } else if (process.argv[2] === 'assess') {
      // Explicit assessment may warm a policy cache. Do it after the test
      // pass and its unified-log query, so it cannot mask the original hold.
      const { findBrowser } = await import('../dist/daemon/viewerLauncher.js');
      const observedAtMs = Date.now();
      const result = await assessBrowser(await findBrowser());
      const line = JSON.stringify({ phase: 'post-failure-assessment', observedAtMs, finishedAtMs: Date.now(), ...result }) + '\n';
      await appendFile(join(process.env.RUNNER_TEMP, 'vitest-macos-capture-signing.jsonl'), line);
      process.stdout.write(line);
    } else process.exitCode = 2;
  } catch { process.exitCode = 1; } // No raw tool or filesystem error text.
}
