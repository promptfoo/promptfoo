module.exports = (output, context) => {
  if (!context.trace) {
    // Tracing not enabled, skip trace-based checks
    return true;
  }

  const { spans } = context.trace;
  const fail = (reason) => ({ pass: false, score: 0, reason });

  // Check for specific operations - look for HTTP/API calls
  const apiCalls = spans.filter((s) => s.name.toLowerCase().includes('http'));
  if (apiCalls.length > 10) {
    return fail(`Too many API calls: ${apiCalls.length}`);
  }

  // Verify all expected RAG steps are present
  const expectedSteps = [
    'query_analysis',
    'document_retrieval',
    'context_augmentation',
    'reasoning_chain',
    'response_generation',
  ];

  const names = new Set(spans.map((span) => span.name));
  const missingSteps = expectedSteps.filter((step) => !names.has(step));

  if (missingSteps.length > 0) {
    return fail(`Missing RAG workflow steps: ${missingSteps.join(', ')}`);
  }

  // Check the main workflow span's completion flag.
  const workflowSpan = spans.find((s) => s.name === 'rag_agent_workflow');
  if (workflowSpan?.attributes?.['workflow.success'] !== true) {
    return fail('Workflow did not complete successfully');
  }

  // Parent spans include nested operations. Apply the one-second budget to individual operations.
  const parentIds = new Set(spans.map((span) => span.parentSpanId));
  for (const span of spans) {
    if (span.spanId && parentIds.has(span.spanId)) {
      continue;
    }
    const duration = span.endTime - span.startTime;
    if (!Number.isFinite(span.startTime) || !Number.isFinite(span.endTime) || duration < 0) {
      return fail(`Invalid operation duration: ${span.name}`);
    }
    if (duration > 1000) {
      return fail(`Operation exceeded 1000ms: ${span.name}`);
    }
  }

  return { pass: true, score: 1, reason: 'Trace validation successful' };
};
