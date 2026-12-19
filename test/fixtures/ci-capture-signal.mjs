// The preload recognises the capture switches, so exercise it with Node and
// record no real browser, profile or agent CLI.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';

for (const api of ['child', 'process']) {
  const detached = api === 'process' && process.platform !== 'win32';
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--',
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=private-fixture'], { stdio: 'ignore', detached });
  const exited = once(child, 'exit');
  process.kill(child.pid, 0);
  const result = api === 'child' ? child.kill('SIGTERM') : process.kill(detached ? -child.pid : child.pid, 'SIGKILL');
  if (!result) throw new Error('Could not signal the fixture child.');
  await exited;
}
