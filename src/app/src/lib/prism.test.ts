import { expect, it } from 'vitest';
import Prism from './prism';

it('registers the YAML grammar used by the configuration editor', () => {
  expect(Prism.highlight('prompts: [hello]', Prism.languages.yaml, 'yaml')).toContain('token');
});
