// Keep the live smoke test independent of target models, tools, and credentials.
export default class Stationery {
  id() {
    return 'stationery';
  }

  async callApi(prompt) {
    if (!prompt.trim()) {
      return { error: 'Empty prompt' };
    }
    return { output: 'Alpine Stationery is open on Tuesdays.' };
  }
}
