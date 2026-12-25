import { context, trace, TraceFlags } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-node';
import {
  shutdownNodeCollectorTracing,
  startTracingToNodeCollector,
} from './node-collector';

/** A trace id and span id a caller could send in its traceparent header. */
const CALLERS_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const CALLERS_SPAN_ID = 'b7ad6b7169203331';

/** Long enough that no batch goes out on its own while a test runs. */
const AN_HOUR_IN_MILLISECONDS = 3_600_000;

/**
 * The tracer an app with no Application Insights records with: every span goes
 * to the collector (here a stand-in that keeps what it gets), named by the app
 * and its environment, every trace kept whatever the caller asked, and what it
 * still holds sent as the app stops. Over the real gRPC path,
 * node-collector.spec.ts runs the whole app.
 */
describe('the tracer an app with no Application Insights sends to the node collector with', () => {
  const sent: ReadableSpan[] = [];
  const collector: SpanExporter = {
    export: (spans, done) => {
      sent.push(...spans);
      done({ code: 0 });
    },
    shutdown: () => Promise.resolve(),
  };
  /** The spans the tests start, still held when the app stops. */
  const started: ReadableSpan[] = [];

  beforeAll(async () => {
    startTracingToNodeCollector(
      {
        endpoint: 'http://customer-apps-collector.monitoring:4317',
        spanProcessor: new BatchSpanProcessor(collector, {
          scheduledDelayMillis: AN_HOUR_IN_MILLISECONDS,
        }),
        resource: resourceFromAttributes({
          'service.name': 'RepoUniqueNormalisedIdentifier',
          'deployment.environment': 'staging',
        }),
        httpOptions: {},
        instrumentations: [],
      },
      {},
      [],
    );
    const callersRequest = trace.setSpanContext(context.active(), {
      traceId: CALLERS_TRACE_ID,
      spanId: CALLERS_SPAN_ID,
      traceFlags: TraceFlags.NONE,
      isRemote: true,
    });
    for (const request of [callersRequest, context.active()]) {
      const span = trace.getTracer('test').startSpan('GET', {}, request);
      span.end();
      started.push(span as unknown as ReadableSpan);
    }
  });

  afterAll(() => {
    trace.disable();
    context.disable();
  });

  it('holds its spans until a batch goes out', () => {
    expect(sent).toEqual([]);
  });

  it('sends every span it holds when the app stops, and stopping again does nothing', async () => {
    await shutdownNodeCollectorTracing();
    await shutdownNodeCollectorTracing();

    expect(sent).toEqual(started);
  });

  it('keeps the trace of a call whose caller asked for its trace to be left out', () => {
    expect(sent[0].spanContext()).toEqual(
      expect.objectContaining({
        traceId: CALLERS_TRACE_ID,
        traceFlags: TraceFlags.SAMPLED,
      }),
    );
  });

  it('names the app and its environment on every span, beside what the SDK says about itself', () => {
    for (const span of sent) {
      expect(span.resource.attributes).toEqual(
        expect.objectContaining({
          'service.name': 'RepoUniqueNormalisedIdentifier',
          'deployment.environment': 'staging',
          'telemetry.sdk.language': 'nodejs',
        }),
      );
    }
  });
});
