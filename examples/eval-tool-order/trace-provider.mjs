import { readFileSync } from 'node:fs';

// Only the fixture name goes through prompt rendering. Tool arguments are data.
const fixtures = new Set(['standard', 'retry', 'literal-order']);

export default class TraceProvider {
  id() {
    return 'saved-tool-trace';
  }

  async callApi(name) {
    if (!fixtures.has(name)) {
      return { error: 'Unknown trace fixture' };
    }
    return { output: readFileSync(new URL(`./${name}.json`, import.meta.url), 'utf8') };
  }
}
