const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const timeout = 2000;

module.exports = async function grade(output) {
  const input = JSON.stringify({ output });
  const worker = run(process.execPath, [path.join(__dirname, 'worker.cjs')], {
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
  });
  // Keep model output off the command line. The promise reports early exits.
  worker.child.stdin.on('error', () => {});
  worker.child.stdin.end(input);
  const { stdout } = await worker.catch((error) => {
    if (error.killed && error.signal === 'SIGKILL') {
      throw new Error(`Grader process exceeded its ${timeout} ms deadline`);
    }
    throw new Error(`Grader process failed: ${error.code ?? error.message}`);
  });
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error('Grader process did not return valid JSON');
  }
};
