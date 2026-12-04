const { execFile } = require('node:child_process');
const path = require('node:path');

const timeout = 2000;

module.exports = function grade(output) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.join(__dirname, 'worker.cjs')],
      {
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              error.killed
                ? `Grader process exceeded its ${timeout} ms deadline`
                : `Grader process failed: ${error.code ?? error.message}`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error('Grader process did not return valid JSON'));
        }
      },
    );
    // Keep model output out of shell commands and command-line arguments.
    child.stdin.on('error', () => {}); // Process exit is reported by the callback.
    child.stdin.end(JSON.stringify({ output }));
  });
};
