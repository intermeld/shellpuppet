// The preload recognises the capture switches, so exercise it with Node and
// record no real browser, profile or agent CLI.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';

const throwingStack = process.argv[2] === '--throwing-stack';
if (throwingStack) Error.prepareStackTrace = () => { throw new Error('stack failed'); };
const outcomes = [];
for (const api of ['child', 'process']) {
  const detached = api === 'process' && process.platform !== 'win32';
  const stdio = api === 'child' ? ['ignore', 'ignore', 'pipe'] : 'ignore';
  const child = spawn(process.execPath, ['-e', 'process.stderr.write("private-fixture"); setInterval(() => {}, 1000)', '--',
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=private-fixture'], { stdio, detached });
  const exited = once(child, 'exit');
  if (child.stderr) await once(child.stderr, 'data');
  process.kill(child.pid, 0);
  const result = api === 'child' ? child.kill('SIGTERM') : process.kill(detached ? -child.pid : child.pid, 'SIGKILL');
  if (!result) throw new Error('Could not signal the fixture child.');
  await exited;
  outcomes.push(result);
}

if (throwingStack) {
  // This is outside the PID range on POSIX and cannot be a Windows PID.
  let failure;
  try { process.kill(99_999_999, 'SIGTERM'); }
  catch (error) {
    failure = { name: error.name, message: error.message, code: error.code, errno: error.errno, syscall: error.syscall };
  }
  console.log(JSON.stringify({ outcomes, failure }));
}
