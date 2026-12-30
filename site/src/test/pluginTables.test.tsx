import React from 'react';

import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { CODING_AGENT_COLLECTIONS } from '../../../src/redteam/constants/codingAgents';
import {
  ALL_PLUGINS,
  PLUGIN_CATEGORIES,
  UI_DISABLED_WHEN_REMOTE_UNAVAILABLE,
} from '../../../src/redteam/constants/plugins';
import PluginTable from '../../docs/_shared/PluginTable';

it('lists exactly the plugins selected by the harmful collection', () => {
  const { container, getAllByTitle } = render(<PluginTable harmfulSubcategories />);
  const remote = new Set<string>(UI_DISABLED_WHEN_REMOTE_UNAVAILABLE);
  expect(getAllByTitle('Requires remote generation')).toHaveLength(
    PLUGIN_CATEGORIES.harmful.filter((id) => remote.has(id)).length,
  );
  const ids = Array.from(container.querySelectorAll('code'), (code) => code.textContent);
  expect(ids.sort()).toEqual([...PLUGIN_CATEGORIES.harmful].sort());
});

it('lists every plugin once and marks those that require remote generation', () => {
  const { container, getAllByTitle } = render(<PluginTable />);
  const ids = Array.from(container.querySelectorAll('code'), (code) => code.textContent);
  expect(ids.sort()).toEqual([...ALL_PLUGINS, ...CODING_AGENT_COLLECTIONS].sort());
  const remote = getAllByTitle('Requires remote generation').map(
    (badge) => badge.closest('tr')?.querySelector('code')?.textContent,
  );
  expect(remote.sort()).toEqual([...new Set(UI_DISABLED_WHEN_REMOTE_UNAVAILABLE)].sort());
});
