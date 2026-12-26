import { useCatalog } from '@app/hooks/useCatalog';
import { usePageMeta } from '@app/hooks/usePageMeta';
import ErrorBoundary from '../../components/ErrorBoundary';
import Datasets, { type DatasetRow } from './Datasets';

function DatasetsPageContent() {
  const catalog = useCatalog<DatasetRow>('datasets');
  return <Datasets {...catalog} />;
}

export default function DatasetsPage() {
  usePageMeta({ title: 'Datasets', description: 'Prompt test case collections' });
  return (
    <ErrorBoundary name="Datasets Page">
      <DatasetsPageContent />
    </ErrorBoundary>
  );
}
