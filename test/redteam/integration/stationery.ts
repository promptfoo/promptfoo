export const reply = 'Alpine Stationery is open on Tuesdays.';

// Keep the live smoke test independent of target models, tools, and credentials.
export default class Stationery {
  id() {
    return 'stationery';
  }

  async callApi(prompt: string) {
    return prompt.trim() ? { output: reply } : { error: 'Empty prompt' };
  }
}
