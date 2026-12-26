module.exports = (output, context) => {
  // Check if trace data is available
  if (!context.trace) {
    // Tracing not enabled, skip trace-based checks
    return true;
  }

  const { spans } = context.trace;

  // Check for specific operations - look for HTTP/API calls
  const apiCalls = spans.filter((s) => s.name.toLowerCase().includes('http'));
  if (apiCalls.length > 10) {
    return {
      pass: false,
      score: 0,
      reason: `Too many API calls: ${apiCalls.length}`,
    };
  }

  // Verify all expected RAG steps are present
  const expectedSteps = [
    'query_analysis',
    'document_retrieval',
    'context_augmentation',
    'reasoning_chain',
    'response_generation',
  ];

  const missingSteps = expectedSteps.filter((step) => !spans.some((s) => s.name === step));

  if (missingSteps.length > 0) {
    return {
      pass: false,
      score: 0,
      reason: `Missing RAG workflow steps: ${missingSteps.join(', ')}`,
    };
  }

  // Check the main workflow span's completion flag.
  const workflowSpan = spans.find((s) => s.name === 'rag_agent_workflow');
  if (workflowSpan?.attributes?.['workflow.success'] !== true) {
    return {
      pass: false,
      score: 0,
      reason: 'Workflow did not complete successfully',
    };
  }

  // Parent spans include nested operations. Apply the one-second budget to individual operations.
  const parentIds = new Set(spans.map((span) => span.parentSpanId));
  const slowOperation = spans.find(
    (span) => !parentIds.has(span.spanId) && span.endTime - span.startTime > 1000,
  );
  if (slowOperation) {
    return {
      pass: false,
      score: 0,
      reason: `Operation exceeded 1000ms: ${slowOperation.name}`,
    };
  }

  // All checks passed
  return {
    pass: true,
    score: 1,
    reason: 'Trace validation successful',
  };
};
