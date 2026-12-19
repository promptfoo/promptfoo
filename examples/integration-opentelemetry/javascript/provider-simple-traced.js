// provider-simple-traced.js
// Local retrieval simulation for site/docs/guides/trace-based-agent-evals.md.

const { BlockList } = require('node:net');
const {
  trace,
  context,
  createContextKey,
  ROOT_CONTEXT,
  defaultTextMapGetter,
  SpanStatusCode,
} = require('@opentelemetry/api');
const { BatchSpanProcessor, TracerProvider } = require('@opentelemetry/sdk-trace');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const {
  ExportResultCode,
  suppressTracing,
  W3CTraceContextPropagator,
} = require('@opentelemetry/core');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } = require('@opentelemetry/semantic-conventions');

const explanations = {
  'quantum computing':
    'Quantum computing uses qubits, superposition, interference, and entanglement. Unlike classical bits, qubits can represent combinations of states before measurement. Quantum algorithms use these properties to solve some problems, such as simulating quantum systems, more efficiently.',
  'machine learning':
    'Machine learning finds patterns in training data instead of relying on explicitly programmed rules. Training adjusts a model to improve its predictions. Testing on separate data shows whether those patterns generalize. Common applications include classification, forecasting, and recommendations.',
};

const propagator = new W3CTraceContextPropagator();

// The OTLP exporter now reads HTTP_PROXY even for local collectors.
// Only override the agent for cleartext loopback. HTTPS needs the SDK's TLS settings.
function isLoopbackHttp(endpoint) {
  const { protocol, hostname } = new URL(endpoint);
  if (protocol !== 'http:') {
    return false;
  }
  if (hostname === 'localhost' || hostname === 'localhost.') {
    return true;
  }
  const loopback = new BlockList();
  loopback.addSubnet('127.0.0.0', 8);
  loopback.addAddress('::1', 'ipv6');
  return hostname.startsWith('[')
    ? loopback.check(hostname.slice(1, -1), 'ipv6')
    : loopback.check(hostname);
}

function traceUrl() {
  const specific = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (specific) {
    return specific;
  }
  // Accept a generic base URL or a complete traces URL from older examples.
  const url = new URL(process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://127.0.0.1:4318');
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/v1/traces') ? path : `${path}/v1/traces`;
  return url.href;
}

const workflowSpans = createContextKey('workflow spans');

// Keep each row's export result separate. Spans outside a call still use SDK batching.
class WorkflowSpanProcessor extends BatchSpanProcessor {
  constructor(exporter, contextManager) {
    super({ exporter });
    this.contextManager = contextManager;
  }

  onEnd(span) {
    const spans = this.contextManager.active().getValue(workflowSpans);
    if (spans) {
      spans.push(span);
    } else {
      super.onEnd(span);
    }
  }
}

async function exportSpans(exporter, spans) {
  if (spans.length === 0) {
    return;
  }
  await context.with(
    suppressTracing(context.active()),
    () =>
      new Promise((resolve, reject) => {
        exporter.export(spans, (result) => {
          if (result.code === ExportResultCode.SUCCESS) {
            resolve();
          } else {
            reject(result.error ?? new Error('Failed to export workflow spans'));
          }
        });
      }),
  );
}

class SimpleTracedProvider {
  constructor() {
    // Leave Promptfoo's global OpenTelemetry setup intact.
    this.context = new AsyncLocalStorageContextManager().enable();
    const url = traceUrl();
    this.exporter = new OTLPTraceExporter({
      url,
      httpAgentOptions: isLoopbackHttp(url) ? { keepAlive: true, proxyEnv: {} } : undefined,
    });
    this.tracerProvider = new TracerProvider({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: 'simple-traced-provider',
        [ATTR_SERVICE_VERSION]: '1.0.0',
      }),
      spanProcessors: [new WorkflowSpanProcessor(this.exporter, this.context)],
    });
    this.tracer = this.tracerProvider.getTracer('simple-traced-provider', '1.0.0');
  }

  id() {
    return 'simple-traced-provider';
  }

  async cleanup() {
    this.context.disable();
    await this.tracerProvider.shutdown();
  }

  async callApi(prompt, promptfooContext) {
    const parent = propagator.extract(ROOT_CONTEXT, promptfooContext ?? {}, defaultTextMapGetter);
    if (!trace.getSpanContext(parent)) {
      return this._untracedCallApi(prompt);
    }
    const spans = [];
    let result;
    try {
      result = await this.context.with(parent.setValue(workflowSpans, spans), () =>
        this._tracedCallApi(prompt, promptfooContext),
      );
    } catch (error) {
      // A failed export must not replace the original workflow error.
      await exportSpans(this.exporter, spans).catch(() => {});
      throw error;
    }
    await exportSpans(this.exporter, spans);
    return result;
  }

  async _tracedCallApi(prompt, promptfooContext) {
    const { context, tracer } = this;

    async function runInSpan(name, attributes, fn) {
      const parent = context.active();
      const span = tracer.startSpan(name, { attributes }, parent);
      try {
        const result = await context.with(trace.setSpan(parent, span), fn);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    }

    return runInSpan(
      'rag_agent_workflow',
      {
        'promptfoo.evaluation_id': promptfooContext.evaluationId,
        'promptfoo.test_case_id': promptfooContext.testCaseId,
        'prompt.length': prompt.length,
        'agent.type': 'rag_assistant',
        'agent.version': '2.0',
      },
      async () => {
        const span = trace.getSpan(context.active());
        const startTime = Date.now();
        let totalTokens = 0;
        let userIntent;
        let topic;
        const documents = [];

        // Step 1: Query Analysis
        await runInSpan(
          'query_analysis',
          {
            'step.type': 'preprocessing',
            'model.name': 'gpt-3.5-turbo',
          },
          async () => {
            const span = trace.getSpan(context.active());
            span.addEvent('analyzing_user_intent');
            await new Promise((resolve) => setTimeout(resolve, 60));
            topic = prompt.toLowerCase().includes('quantum')
              ? 'quantum computing'
              : 'machine learning';

            userIntent = {
              type: prompt.toLowerCase().includes('compare')
                ? 'comparison'
                : prompt.toLowerCase().includes('explain')
                  ? 'explanation'
                  : 'general',
              entities: topic === 'quantum computing' ? [topic, 'classical computing'] : [topic],
              complexity: 'medium',
            };

            span.setAttributes({
              'intent.type': userIntent.type,
              'intent.entities': JSON.stringify(userIntent.entities),
              'intent.complexity': userIntent.complexity,
              'tokens.used': 120,
            });
            totalTokens += 120;
          },
        );

        // Step 2: Document Retrieval
        await runInSpan(
          'document_retrieval',
          {
            'retrieval.method': 'vector_similarity',
            'retrieval.index': 'technical_docs',
          },
          async () => {
            const retrievalSpan = trace.getSpan(context.active());

            // Simulate multiple retrieval attempts
            for (let i = 0; i < 3; i++) {
              await runInSpan(
                `retrieve_document_${i}`,
                {
                  'document.index': i,
                  'tool.name': 'search_corpus',
                },
                async () => {
                  const docSpan = trace.getSpan(context.active());
                  const retrievalDelay = 50 + i * 20;
                  await new Promise((resolve) => setTimeout(resolve, retrievalDelay));

                  const doc = {
                    id: `doc_${i + 1}`,
                    title: `Technical Document ${i + 1}`,
                    relevance_score: 0.95 - i * 0.1,
                    chunk_count: 5,
                    source: i === 0 ? 'arxiv' : i === 1 ? 'wikipedia' : 'textbook',
                  };

                  docSpan.setAttributes({
                    'document.id': doc.id,
                    'document.title': doc.title,
                    'document.relevance_score': doc.relevance_score,
                    'document.source': doc.source,
                  });

                  docSpan.addEvent('document_retrieved', {
                    chunk_count: doc.chunk_count,
                    processing_time_ms: retrievalDelay,
                  });

                  documents.push(doc);
                },
              );
            }

            retrievalSpan.setAttributes({
              'retrieval.document_count': documents.length,
              'retrieval.top_score': Math.max(...documents.map((d) => d.relevance_score)),
            });
          },
        );

        // Step 3: Context Augmentation
        await runInSpan(
          'context_augmentation',
          {
            'augmentation.strategy': 'rerank_and_merge',
          },
          async () => {
            const span = trace.getSpan(context.active());
            await new Promise((resolve) => setTimeout(resolve, 60));

            span.addEvent('reranking_documents', {
              original_count: documents.length,
              strategy: 'cross_encoder',
            });

            span.addEvent('merging_contexts', {
              merge_strategy: 'weighted_concatenation',
              max_context_length: 4096,
            });

            span.setAttributes({
              'context.final_length': 3500,
              'context.document_count': 2,
              'tokens.used': 250,
            });
            totalTokens += 250;
          },
        );

        // Step 4: Reasoning Chain
        await runInSpan(
          'reasoning_chain',
          {
            'reasoning.type': 'chain_of_thought',
            'model.name': 'gpt-4',
          },
          async () => {
            const reasoningSpan = trace.getSpan(context.active());

            // Simulate multiple reasoning steps
            const reasoningSteps = [
              { step: 'identify_key_concepts', duration: 320, tokens: 180 },
              { step: 'analyze_relationships', duration: 450, tokens: 220 },
              { step: 'synthesize_answer', duration: 580, tokens: 350 },
            ];

            for (const step of reasoningSteps) {
              await runInSpan(`reasoning_${step.step}`, {}, async () => {
                const stepSpan = trace.getSpan(context.active());
                await new Promise((resolve) => setTimeout(resolve, step.duration));

                stepSpan.addEvent(`${step.step}_completed`, {
                  processing_time_ms: step.duration,
                  confidence_score: 0.85 + Math.random() * 0.1,
                });

                stepSpan.setAttributes({
                  'step.name': step.step,
                  'step.duration_ms': step.duration,
                  'step.tokens': step.tokens,
                });

                totalTokens += step.tokens;
              });
            }

            reasoningSpan.setAttributes({
              'reasoning.total_steps': reasoningSteps.length,
              'reasoning.total_tokens': reasoningSteps.reduce((sum, s) => sum + s.tokens, 0),
            });
          },
        );

        // Step 5: Response Generation
        let response;
        await runInSpan(
          'response_generation',
          {
            'generation.type': 'augmented_response',
            'model.name': 'gpt-4',
            'tool.name': 'compose_answer',
          },
          async () => {
            const span = trace.getSpan(context.active());
            await new Promise((resolve) => setTimeout(resolve, 160));

            response = {
              text:
                `Based on my analysis of ${documents.length} technical documents, here's an explanation of ${topic}:\n\n` +
                `${explanations[topic]}\n\n` +
                `Citations: ${documents.map((d) => d.title).join(', ')}.`,
              citations: documents.map((d) => ({
                id: d.id,
                title: d.title,
                relevance: d.relevance_score,
              })),
              confidence: 0.92,
            };

            span.setAttributes({
              'response.length': response.text.length,
              'response.citations_count': response.citations.length,
              'response.confidence': response.confidence,
              'tokens.used': 450,
            });

            span.addEvent('response_finalized', {
              word_count: response.text.split(' ').length,
              paragraph_count: response.text.split('\n\n').length,
            });

            totalTokens += 450;
          },
        );

        // Add final span attributes
        span.setAttributes({
          'workflow.total_duration_ms': Date.now() - startTime,
          'workflow.total_steps': 5,
          'workflow.total_tokens': totalTokens,
          'workflow.success': true,
          'response.confidence': response.confidence,
        });

        span.addEvent('workflow_completed', {
          total_processing_time_ms: Date.now() - startTime,
          documents_used: documents.length,
          reasoning_steps: 3,
        });

        return {
          output: response.text,
          tokenUsage: {
            total: totalTokens,
            prompt: Math.floor(totalTokens * 0.4),
            completion: Math.floor(totalTokens * 0.6),
          },
          metadata: {
            citations: response.citations,
            confidence: response.confidence,
            workflow_duration_ms: Date.now() - startTime,
          },
        };
      },
    );
  }

  async _untracedCallApi(prompt) {
    // Simple implementation without tracing
    await new Promise((resolve) => setTimeout(resolve, 100));

    const topic = prompt.toLowerCase().includes('quantum')
      ? 'quantum computing'
      : 'machine learning';
    return {
      output: explanations[topic],
      tokenUsage: {
        total: 50,
        prompt: 30,
        completion: 20,
      },
    };
  }
}

module.exports = SimpleTracedProvider;
