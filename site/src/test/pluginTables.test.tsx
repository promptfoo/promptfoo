import React from 'react';

import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import {
  PLUGIN_CATEGORIES,
  UI_DISABLED_WHEN_REMOTE_UNAVAILABLE,
} from '../../../src/redteam/constants/plugins';
import PluginTable from '../../docs/_shared/PluginTable';
import VulnerabilityCategoriesTables from '../../docs/_shared/VulnerabilityCategoriesTables';

it('lists exactly the plugins selected by the harmful collection', () => {
  const { container } = render(<VulnerabilityCategoriesTables harmfulSubcategories />);
  const ids = Array.from(container.querySelectorAll('code'), (code) => code.textContent);
  expect(ids.sort()).toEqual([...PLUGIN_CATEGORIES.harmful].sort());
});

it('marks every plugin that requires remote generation', () => {
  const { getAllByTitle } = render(<PluginTable />);
  const remote = getAllByTitle('Uses remote inference').map(
    (badge) => badge.closest('tr')?.querySelector('code')?.textContent,
  );
  expect(remote).toEqual(expect.arrayContaining([...UI_DISABLED_WHEN_REMOTE_UNAVAILABLE]));
});
