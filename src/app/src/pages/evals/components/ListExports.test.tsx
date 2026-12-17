import { TooltipProvider } from '@app/components/ui/tooltip';
import ReportsTable from '@app/pages/redteam/report/components/ReportsTable';
import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { captureDownloads } from '@app/tests/downloads';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'csv-parse/browser/esm/sync';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import EvalsTable from './EvalsTable';

vi.mock('@app/utils/api');

describe('viewer list CSV downloads', () => {
  it.each(['evals', 'reports'])(
    'exports %s descriptions as text while retaining CSV structure',
    async (list) => {
      const files = captureDownloads();
      const user = userEvent.setup();
      const row = {
        evalId: 'eval-1',
        createdAt: 1,
        description: '=1+2',
        datasetId: null,
        isRedteam: true,
        label: 'eval-1',
        numTests: 1,
        passRate: 100,
        attackSuccessRate: 0,
        providers: [{ id: 'echo', label: '@target, "quoted"' }],
      };
      mockCallApiRoutes([
        {
          path: /^\/results/,
          repeat: true,
          response: {
            data: [row, { ...row, evalId: 'eval-2', description: 'Résumé, "quoted"\nnext line' }],
          },
        },
      ]);

      render(
        <TooltipProvider>
          <MemoryRouter>
            {list === 'evals' ? (
              <EvalsTable showUtilityButtons onEvalSelected={vi.fn()} />
            ) : (
              <ReportsTable onReportSelected={vi.fn()} />
            )}
          </MemoryRouter>
        </TooltipProvider>,
      );
      await screen.findByText('=1+2');
      await user.click(screen.getByRole('button', { name: 'Export' }));
      await user.click(screen.getByRole('menuitem', { name: 'Export CSV' }));

      expect(files).toHaveLength(1);
      const rows = parse(await files[0].blob!.text(), { columns: true });
      const field = list === 'evals' ? 'Description' : 'Name';
      expect(rows).toMatchObject([
        { [field]: "'=1+2", '# Tests': '1' },
        { [field]: 'Résumé, "quoted"\nnext line', '# Tests': '1' },
      ]);
      if (list === 'reports') {
        expect(rows[0]).toMatchObject({ Target: `'@target, "quoted"` });
      }
    },
  );
});
