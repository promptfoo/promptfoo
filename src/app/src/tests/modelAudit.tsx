import {
  type HistoricalScan,
  useModelAuditConfigStore,
  useModelAuditHistoryStore,
} from '@app/pages/model-audit/stores';
import History from '@app/pages/model-audit-history/page';
import Latest from '@app/pages/model-audit-latest/page';
import Detail from '@app/pages/model-audit-result/page';
import Setup from '@app/pages/model-audit-setup/page';
import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect } from 'vitest';
import { ListScansQuerySchema } from '../../../types/api/modelAudit';

export function listQuery(url: string) {
  const [path, search] = url.split('?');
  if (path === '/model-audit/scans') {
    return ListScansQuerySchema.safeParse(Object.fromEntries(new URLSearchParams(search))).data;
  }
  return undefined;
}

export function savedScan(overrides: Partial<HistoricalScan> = {}): HistoricalScan {
  return {
    id: 'scan-12',
    name: 'Weights',
    modelPath: '/models/weights.npz',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    hasErrors: false,
    results: { path: '/models/weights.npz', success: true, issues: [] },
    ...overrides,
  };
}

export function resetViewer() {
  useModelAuditHistoryStore.setState(useModelAuditHistoryStore.getInitialState());
  useModelAuditConfigStore.setState(useModelAuditConfigStore.getInitialState());
  useModelAuditConfigStore.persist.clearStorage();
}

export function openViewer(url: string) {
  const router = createMemoryRouter(
    [
      { path: '/model-audits', Component: History },
      { path: '/model-audit', Component: Latest },
      { path: '/model-audit/:id', Component: Detail },
      { path: '/model-audit/setup', Component: Setup },
    ],
    { initialEntries: [url] },
  );
  const user = userEvent.setup();
  renderWithProviders(<RouterProvider router={router} />);
  return { user, router };
}

export function setDraft() {
  useModelAuditConfigStore
    .getState()
    .setPaths([{ name: 'draft.pkl', path: '/draft.pkl', type: 'file' }]);
}

export const installation = { path: '/model-audit/check-installed', response: { installed: true } };

export async function expectEmptySetup() {
  expect(await screen.findByRole('button', { name: 'Start Security Scan' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Remove draft.pkl' })).not.toBeInTheDocument();
}
