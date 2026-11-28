const { execFile } = require('node:child_process');
const path = require('node:path');

module.exports = function grade(output) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.join(__dirname, 'worker.cjs')],
      {
        timeout: 2000,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              error.killed
                ? 'Grader process exceeded its 2000 ms deadline'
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
