import { expect, it } from 'vitest';
import { formatTagLabel } from './blog';

it('keeps technology acronyms uppercase across hyphenated tag labels', () => {
  expect(formatTagLabel('llm-OWASP-mCp-rag-agi-a2a-eu')).toBe('LLM OWASP MCP RAG AGI A2A EU');
});
