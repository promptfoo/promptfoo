import { Alert, AlertContent, AlertDescription, AlertTitle } from '@app/components/ui/alert';
import { Button } from '@app/components/ui/button';
import { Download } from 'lucide-react';
import TraceTimeline from './TraceTimeline';
import type { TraceData, TraceSpan } from '@promptfoo/types/tracing';

export interface Trace {
  traceId: string;
  metadata?: TraceData['metadata'];
  testCaseId?: string | number;
  spans?: Partial<TraceSpan>[];
}

interface TraceViewProps {
  evaluationId?: string;
  testCaseId?: string;
  testIndex?: number;
  promptIndex?: number;
  traces?: Trace[];
}

export default function TraceView({
  evaluationId,
  testCaseId,
  testIndex,
  promptIndex,
  traces = [],
}: TraceViewProps) {
  if (!evaluationId) {
    return null;
  }

  if (traces.length === 0) {
    return (
      <div className="p-2">
        <p className="text-sm text-muted-foreground">No traces available for this evaluation</p>
      </div>
    );
  }

  const handleExportTraces = (tracesToExport: Trace[]) => {
    const exportData = {
      evaluationId,
      testCaseId,
      exportedAt: new Date().toISOString(),
      traces: tracesToExport,
    };
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `traces-${evaluationId}${testCaseId ? `-${testCaseId}` : ''}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Custom test IDs can be shared by multiple outputs. Honor recorded coordinates
  // when available and keep the legacy composed-ID fallback.
  const candidates = traces.filter(
    ({ metadata }) =>
      (testIndex === undefined || metadata?.testIdx == null || metadata.testIdx === testIndex) &&
      (promptIndex === undefined ||
        metadata?.promptIdx == null ||
        metadata.promptIdx === promptIndex),
  );
  const direct = testCaseId ? candidates.filter((trace) => trace.testCaseId === testCaseId) : [];
  let filteredTraces = testCaseId ? direct : candidates;
  if (!direct.length && testIndex !== undefined && promptIndex !== undefined) {
    filteredTraces = candidates.filter(
      (trace) => trace.testCaseId === `${testIndex}-${promptIndex}`,
    );
  }

  if (filteredTraces.length === 0 && (testCaseId || testIndex !== undefined)) {
    return (
      <div className="p-2">
        <p className="text-sm text-muted-foreground">No traces available for this test case</p>
      </div>
    );
  }

  // If we have traces but no spans, show a helpful message
  const hasAnySpans = filteredTraces.some((trace) => trace.spans && trace.spans.length > 0);

  if (!hasAnySpans) {
    return (
      <div className="p-2">
        <Alert variant="info">
          <AlertContent>
            <AlertTitle>No spans received</AlertTitle>
            <AlertDescription>
              <p>Traces were created but no spans were received. Make sure your provider is:</p>
              <ul className="mt-2 ml-4 list-disc space-y-1">
                <li>Configured to send traces to the OTLP endpoint (http://localhost:4318)</li>
                <li>Creating spans within the trace context</li>
                <li>Properly exporting spans before the evaluation completes</li>
              </ul>
            </AlertDescription>
          </AlertContent>
        </Alert>
      </div>
    );
  }

  return (
    <div>
      <div className="flex justify-end mb-4">
        <Button variant="outline" size="sm" onClick={() => handleExportTraces(filteredTraces)}>
          <Download className="size-4 mr-2" />
          Export Traces
        </Button>
      </div>
      {filteredTraces.map((trace, index) => (
        <div
          key={`trace-${trace.traceId}-${index}`}
          className={index < filteredTraces.length - 1 ? 'mb-6' : ''}
        >
          <TraceTimeline trace={trace as TraceData} />
        </div>
      ))}
    </div>
  );
}
