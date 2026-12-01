export type JsonStringState = 'outside' | 'quoted' | 'escape';

/** Track whether the next character is structural, string content, or escaped. */
export function nextJsonStringState(state: JsonStringState, character: string): JsonStringState {
  switch (state) {
    case 'outside':
      return character === '"' ? 'quoted' : 'outside';
    case 'escape':
      return 'quoted';
    case 'quoted':
      if (character === '\\') {
        return 'escape';
      }
      return character === '"' ? 'outside' : 'quoted';
  }
}
