import React from 'react';

import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import {
  PLUGIN_CATEGORIES,
  UI_DISABLED_WHEN_REMOTE_UNAVAILABLE,
} from '../../../src/redteam/constants/plugins';
import { PLUGINS } from '../../docs/_shared/data/plugins';
import PluginTable from '../../docs/_shared/PluginTable';

it('lists exactly the plugins selected by the harmful collection', () => {
  const { container } = render(<PluginTable harmfulSubcategories />);
  const ids = Array.from(container.querySelectorAll('code'), (code) => code.textContent);
  expect(ids.sort()).toEqual([...PLUGIN_CATEGORIES.harmful].sort());
});

it('lists every plugin once and marks those that require remote generation', () => {
  const { container, getAllByTitle } = render(<PluginTable />);
  const ids = Array.from(container.querySelectorAll('code'), (code) => code.textContent);
  expect(ids.sort()).toEqual([...new Set(PLUGINS.map((plugin) => plugin.pluginId))].sort());
  const remote = getAllByTitle('Requires remote generation').map(
    (badge) => badge.closest('tr')?.querySelector('code')?.textContent,
  );
  expect(remote.sort()).toEqual([...new Set(UI_DISABLED_WHEN_REMOTE_UNAVAILABLE)].sort());
});
