import type { IncomingMessage } from 'http';
import { useAzureMonitor } from '@azure/monitor-opentelemetry';
import type { Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import {
  type Instrumentation,
  registerInstrumentations,
} from '@opentelemetry/instrumentation';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import { TediousInstrumentation } from '@opentelemetry/instrumentation-tedious';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { detectResources, envDetector } from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import diagnosticsChannel from 'diagnostics_channel';
import { SendLogLinesToNodeCollectorProcessor } from './node-collector-log-lines';

// The set-up runs as its file loads and would start sending, so the monitor
// library, the exporter and the pino instrumentation are stand-ins, and the
// instrumentations are handed over but never switched on: the tests read what
// the set-up gives each library, and nothing is sent.
jest.mock('@azure/monitor-opentelemetry', () => ({
  useAzureMonitor: jest.fn(),
}));
jest.mock('@opentelemetry/exporter-trace-otlp-grpc', () => ({
  OTLPTraceExporter: jest.fn(),
}));
jest.mock('@opentelemetry/instrumentation', () => ({
  ...jest.requireActual('@opentelemetry/instrumentation'),
  registerInstrumentations: jest.fn(),
}));
jest.mock('@opentelemetry/instrumentation-pino', () => ({
  PinoInstrumentation: jest.fn(),
}));

const CONNECTION_STRING =
  'InstrumentationKey=00000000-0000-0000-0000-000000000000';
const NODE_COLLECTOR = 'http://customer-apps-collector.monitoring:4317';

/** An attribute set outside the app, as a chart or the machine could set one. */
const ATTRIBUTE_SET_OUTSIDE_THE_APP = 'k8s.cluster.name=a-cluster';

/** Puts an environment setting back as the machine had it. */
function putBack(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/**
 * An app with Application Insights on a shard that also names its node
 * collector: every span still goes to Application Insights, and goes to the
 * collector too, after the template's own span processor has cut the query text
 * off its address, as the platform services send to both. The spans name the
 * app's environment as well as its name, added to the monitor library's own
 * description of the app. The calls made with fetch and to the database are
 * recorded as well, and a database call's span holds no SQL text. Every log line
 * goes to both as well, once each.
 */
describe('an app with Application Insights on a shard that names its node collector', () => {
  const settingsOfTheMachine = Object.fromEntries(
    [
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'APPLICATIONINSIGHTS_CONNECTION_STRING',
      'APP_ENV',
      'OTEL_SERVICE_NAME',
      'OTEL_RESOURCE_ATTRIBUTES',
    ].map((name) => [name, process.env[name]]),
  );
  let options: {
    instrumentationOptions: {
      http: Record<string, unknown> & {
        startIncomingSpanHook: (request: IncomingMessage) => unknown;
      };
    };
    tracesPerSecond?: number;
    spanProcessors: unknown[];
    logRecordProcessors: unknown[];
  };
  let instrumentations: Instrumentation[];
  /** What the set-up listens with for the app Fastify makes, to name its requests. */
  let nameRequests: Parameters<typeof diagnosticsChannel.subscribe>;

  beforeAll(async () => {
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = CONNECTION_STRING;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = NODE_COLLECTOR;
    process.env.APP_ENV = 'staging';
    process.env.OTEL_RESOURCE_ATTRIBUTES = ATTRIBUTE_SET_OUTSIDE_THE_APP;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const subscribed = jest.spyOn(diagnosticsChannel, 'subscribe');

    await import('./instrument');

    [nameRequests] = subscribed.mock.calls.filter(
      ([channel]) => channel === 'fastify.initialization',
    );

    options = (useAzureMonitor as jest.Mock).mock.calls[0][0];
    instrumentations = (registerInstrumentations as jest.Mock).mock.calls[0][0]
      .instrumentations;
  });

  afterAll(() => {
    // Jest runs other files' tests in this process, whose apps name no request.
    diagnosticsChannel.unsubscribe(...nameRequests);
    // The collector's instrumentations switch themselves on as they are made;
    // the pino one is a stand-in with nothing to switch off.
    for (const instrumentation of instrumentations) {
      if (!(instrumentation instanceof PinoInstrumentation)) {
        instrumentation.disable();
      }
    }
    jest.restoreAllMocks();
    for (const [name, value] of Object.entries(settingsOfTheMachine)) {
      putBack(name, value);
    }
  });

  it('sends to the collector at the address the chart gives', () => {
    expect(OTLPTraceExporter).toHaveBeenCalledTimes(1);
    expect(OTLPTraceExporter).toHaveBeenCalledWith({ url: NODE_COLLECTOR });
  });

  it('sends every span to the collector as well as to Application Insights, once its query text is cut off', () => {
    expect(options.spanProcessors).toEqual([
      expect.objectContaining({ onStart: expect.any(Function) }),
      expect.any(BatchSpanProcessor),
    ]);
    expect(options.tracesPerSecond).toBe(0);
  });

  /**
   * The monitor library hands every line to its own processor and to the ones it
   * is given, so one given to it sends each line once, and the set-up starts no
   * log pipeline of its own beside the library's: its one bridge from pino is the
   * one the library's lines come through.
   */
  it('sends every log line to the collector as well as to Application Insights, once', () => {
    expect(options.logRecordProcessors).toEqual([
      expect.any(SendLogLinesToNodeCollectorProcessor),
    ]);
    expect(PinoInstrumentation).toHaveBeenCalledTimes(1);
    expect(PinoInstrumentation).toHaveBeenCalledWith();
  });

  it('names the app and its environment on the spans, after any attribute set outside the app', () => {
    expect(process.env.OTEL_RESOURCE_ATTRIBUTES).toBe(
      `${ATTRIBUTE_SET_OUTSIDE_THE_APP},service.name=RepoUniqueNormalisedIdentifier,deployment.environment=staging`,
    );
  });

  /**
   * The monitor library reads the setting with OpenTelemetry's environment
   * detector as it describes the app, and adds what it finds to the rest of its
   * description. A resource given to it in code would take the place of that
   * description instead, so the set-up gives it none.
   */
  it('adds the app and its environment to the description the monitor library makes of the app, taking the place of none of it', () => {
    expect(options).not.toHaveProperty('resource');
    expect(detectResources({ detectors: [envDetector] }).attributes).toEqual({
      'k8s.cluster.name': 'a-cluster',
      'service.name': 'RepoUniqueNormalisedIdentifier',
      'deployment.environment': 'staging',
    });
  });

  it('leaves the query text off the span of a request the app answers, and keeps the health and settings rules', () => {
    expect(options.instrumentationOptions.http).toEqual({
      enabled: true,
      ignoreIncomingRequestHook: expect.any(Function),
      ignoreOutgoingRequestHook: expect.any(Function),
      startIncomingSpanHook: expect.any(Function),
    });
    expect(
      options.instrumentationOptions.http.startIncomingSpanHook(
        {} as IncomingMessage,
      ),
    ).toStrictEqual({ 'url.query': undefined });
  });

  it('records the calls made with fetch and to the database as well as the log lines', () => {
    expect(instrumentations).toEqual([
      expect.any(PinoInstrumentation),
      expect.any(UndiciInstrumentation),
      expect.any(TediousInstrumentation),
    ]);
  });

  it('gives a database call span which database it reached, without the text of the query', async () => {
    const database = instrumentations.find(
      (instrumentation) => instrumentation instanceof TediousInstrumentation,
    ) as TediousInstrumentation;
    const sent = new InMemorySpanExporter();
    const tracerProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(sent)],
    });
    database.setTracerProvider(tracerProvider);
    const call = {
      'db.namespace': 'orders',
      'db.system.name': 'microsoft.sql_server',
      'db.operation.name': 'execSql',
      'server.address': 'orders.database.example.com',
    };

    // The tracer the instrumentation starts each database call's span with,
    // given the attributes it gives every call.
    (database as unknown as { tracer: Tracer }).tracer
      .startSpan('execSql orders', {
        attributes: { ...call, 'db.query.text': 'SELECT 1' },
      })
      .end();
    await tracerProvider.forceFlush();

    expect(sent.getFinishedSpans()[0].attributes).toEqual(call);
    await tracerProvider.shutdown();
  });
});
