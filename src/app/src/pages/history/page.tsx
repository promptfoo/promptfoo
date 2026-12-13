import { useCatalog } from '@app/hooks/useCatalog';
import { usePageMeta } from '@app/hooks/usePageMeta';
import ErrorBoundary from '../../components/ErrorBoundary';
import History from './History';
import type { StandaloneEval } from '@promptfoo/types/standaloneEval';

interface HistoryPageProps {
  showDatasetColumn?: boolean;
}

function HistoryPageContent({ showDatasetColumn = true }: HistoryPageProps) {
  const catalog = useCatalog<StandaloneEval>('history');
  return <History {...catalog} showDatasetColumn={showDatasetColumn} />;
}

export default function HistoryPage({ showDatasetColumn = true }: HistoryPageProps) {
  usePageMeta({ title: 'History', description: 'Evaluation history' });

  return (
    <ErrorBoundary name="History Page">
      <HistoryPageContent showDatasetColumn={showDatasetColumn} />
    </ErrorBoundary>
  );
}
