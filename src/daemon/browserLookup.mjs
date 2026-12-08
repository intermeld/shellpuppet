import { execFile } from 'node:child_process';
import { execPath } from 'node:process';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';

// chrome-launcher may block in a synchronous system query. Its own Node
// process can be killed even while that query is running.
const lookup = `
  let found = [];
  try {
    const { Launcher } = await import(process.argv[1]);
    found = Launcher.getInstallations();
  } catch {
    // chrome-launcher throws on Linux when it finds no installation.
  }
  process.stdout.write(JSON.stringify(found));
`;

// The deadline can expire before this worker even starts.
if (!receiveMessageOnPort(parentPort)) {
  const child = execFile(execPath, ['--input-type=module', '-e', lookup, workerData], {
    windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024,
  }, (error, stdout) => {
    if (error) throw error;
    parentPort.postMessage(stdout);
    parentPort.close();
  });
  parentPort.once('message', () => {
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill('SIGKILL');
  });
}
