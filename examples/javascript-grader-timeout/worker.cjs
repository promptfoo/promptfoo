const { readFileSync } = require('node:fs');

const { output } = JSON.parse(readFileSync(0, 'utf8'));
if (output === 'HANG') {
  // Deliberately simulate a CPU-bound grader bug. The parent kills this process.
  while (true) {
    Math.sqrt(2);
  }
}
const pass = output === 'PASS';
process.stdout.write(
  JSON.stringify({
    pass,
    score: pass ? 1 : 0,
    reason: pass ? 'Accepted fixture' : 'Rejected fixture',
  }),
);
