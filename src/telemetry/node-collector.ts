/**
 * Sends the app's traces to the OpenTelemetry collector of the shard it runs on,
 * when the shard names one. Each cloud keeps its telemetry in its own store
 * (decision MC-D4): on AWS a collector for customer apps alone writes each app's
 * traces and log lines to that app's own store (plan step 1533), and the
 * platform's dependency map draws an app's calls to other services and to its
 * database from the spans of those calls. The chart sets
 * OTEL_EXPORTER_OTLP_ENDPOINT from its nodeCollectorEndpoint value, which is
 * empty unless a shard sets it (on AWS
 * http://customer-apps-collector.monitoring:4317). With no address nothing here
 * is made, and the app sends no OTLP at all.
 *
 * This file sends the traces: the span of each request the app answers, and of
 * each call it makes over HTTP (the http module and fetch) and to its database.
 * node-collector-log-lines.ts sends the log lines to the same address. Never
 * figures: the collector takes none. Everything goes over gRPC, the one way the
 * collector takes it, within the limits of one call (node-collector-exporter.ts),
 * in batches and in the background, so a collector that does not answer never
 * holds up a request: a batch it does not take is dropped. Every trace is kept.
 *
 * Counterparts: telemetry/instrument.ts, which sets this up as the app starts,
 * beside Application Insights when the app has that too, and
 * telemetry/telemetry-shutdown.ts, which sends what is still held as the app
 * stops.
 */
import type { Context, Span, SpanOptions, Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import {
  type Instrumentation,
  registerInstrumentations,
} from '@opentelemetry/instrumentation';
import {
  HttpInstrumentation,
  type HttpInstrumentationConfig,
} from '@opentelemetry/instrumentation-http';
import { TediousInstrumentation } from '@opentelemetry/instrumentation-tedious';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import {
  defaultResource,
  type Resource,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  NodeTracerProvider,
  type ReadableSpan,
  type Span as StartedSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import { resolveAppEnv } from '../config/config-file';
import {
  MOST_RECORDS_IN_ONE_CALL,
  SendWithinLimitsExporter,
  prepareSpan,
} from './node-collector-exporter';
import {
  keepRequestOperation,
  nameRequestAnsweredBeforeAnyHook,
} from './request-operation';

/** OpenTelemetry's own setting for the address of the collector an app sends to. */
const NODE_COLLECTOR_ADDRESS_SETTING = 'OTEL_EXPORTER_OTLP_ENDPOINT';

/**
 * The attribute the HTTP instrumentations write the query text of an address
 * under: the part after the question mark.
 */
const QUERY_TEXT_ATTRIBUTE = 'url.query';

/** The attribute the database instrumentation writes the SQL text of a call under. */
const DATABASE_QUERY_TEXT_ATTRIBUTE = 'db.query.text';

/**
 * OpenTelemetry's setting that lists attributes for a library to add to its own
 * description of the app: name=value pairs split by commas, each value
 * percent-encoded.
 */
const RESOURCE_ATTRIBUTES_SETTING = 'OTEL_RESOURCE_ATTRIBUTES';

/**
 * The attributes an HTTP instrumentation lays over its own as it starts a span,
 * which leave the query text of the address off: an attribute given no value is
 * not set. The span of a request the app answers, and of a call it makes with
 * fetch, would otherwise carry it, and no record holds a query string (the
 * scaffold safe defaults, decided 2026-11-29, plan step 441). The span of a call
 * made with the http module carries its query only in its whole address, which
 * the span processor in instrument.ts cuts at the question mark.
 */
const leaveQueryTextOff = () => ({ [QUERY_TEXT_ATTRIBUTE]: undefined });

/**
 * The tracer the database instrumentation starts its spans with, which gives each
 * span its attributes without the call's SQL text. The instrumentation starts its
 * spans with startSpan alone; every other method is the tracer's own.
 */
function leavingSqlTextOff(tracer: Tracer): Tracer {
  return Object.assign(Object.create(tracer) as Tracer, {
    startSpan: (name: string, options?: SpanOptions, context?: Context): Span =>
      tracer.startSpan(
        name,
        {
          ...options,
          attributes: {
            ...options?.attributes,
            [DATABASE_QUERY_TEXT_ATTRIBUTE]: undefined,
          },
        },
        context,
      ),
  });
}

/**
 * Records each call the app makes to its SQL Server database, through tedious,
 * the mssql package's driver, as an outgoing call span: which database, how long
 * and whether it worked, without the call's SQL text, as the platform services
 * record theirs unless a shard asks for the text (CommonLayer's
 * Monitoring:RecordDatabaseQueryText). The instrumentation writes the text as it
 * starts each span, so the tracer it starts them with leaves the text off.
 */
class DatabaseCallInstrumentation extends TediousInstrumentation {
  protected override get tracer(): Tracer {
    return leavingSqlTextOff(super.tracer);
  }
}

/**
 * Sends each span to the collector once it ends, in batches and in the
 * background, naming the request it was made in (request-operation.ts).
 */
class SendSpansToNodeCollectorProcessor extends BatchSpanProcessor {
  private readonly exporter: SendWithinLimitsExporter<ReadableSpan>;

  constructor(endpoint: string) {
    // An address that starts with http:// is sent to without TLS, as the
    // collector's own Service in the cluster takes it.
    const exporter = new SendWithinLimitsExporter<ReadableSpan>(
      new OTLPTraceExporter({ url: endpoint }),
      prepareSpan,
    );
    super(exporter, { maxExportBatchSize: MOST_RECORDS_IN_ONE_CALL });
    this.exporter = exporter;
  }

  override onStart(span: StartedSpan, startedIn: Context): void {
    keepRequestOperation(span, startedIn);
  }

  override onEnd(span: ReadableSpan): void {
    nameRequestAnsweredBeforeAnyHook(span);
    super.onEnd(span);
  }

  override shutdown(): Promise<void> {
    this.exporter.startStopping();
    return super.shutdown();
  }
}

/** What sending to the shard's node collector adds to the app's tracing. */
export interface NodeCollectorTracing {
  /** The collector's address. */
  endpoint: string;
  /**
   * Sends each span to the collector once it ends, in batches and in the
   * background: a request never waits for the collector.
   */
  spanProcessor: SpanProcessor;
  /**
   * The app's own name and the environment it runs in (APP_ENV), which every
   * span and log line the collector gets carries as service.name and
   * deployment.environment.
   */
  resource: Resource;
  /** What the HTTP instrumentation does as well: a request's span leaves the query text off. */
  httpOptions: HttpInstrumentationConfig;
  /** The calls the HTTP instrumentation does not see: those made with fetch, and to the database. */
  instrumentations: Instrumentation[];
}

/**
 * What sending to the shard's node collector adds, made when the chart gives the
 * app the collector's address, and undefined when it gives none: then nothing is
 * made, so no exporter starts and no connection is tried.
 */
export function nodeCollectorTracing(
  serviceName: string,
): NodeCollectorTracing | undefined {
  const endpoint = process.env[NODE_COLLECTOR_ADDRESS_SETTING]?.trim();
  if (!endpoint) {
    return undefined;
  }
  return {
    endpoint,
    spanProcessor: new SendSpansToNodeCollectorProcessor(endpoint),
    resource: resourceFromAttributes({
      'service.name': serviceName,
      'deployment.environment': resolveAppEnv(),
    }),
    httpOptions: { startIncomingSpanHook: leaveQueryTextOff },
    instrumentations: [
      new UndiciInstrumentation({ startSpanHook: leaveQueryTextOff }),
      new DatabaseCallInstrumentation(),
    ],
  };
}

/**
 * Lists the app's name and environment in OTEL_RESOURCE_ATTRIBUTES, for an app
 * with Application Insights, whose monitor library hands the collector its
 * spans: the library adds what the setting lists to its own description of the
 * app, as it adds OTEL_SERVICE_NAME, while a resource given to it in code takes
 * the place of that whole description (the OpenTelemetry SDK's own attributes,
 * and what it detects of the machine and of AKS). They go after any attribute
 * set outside the app, so the app's own win.
 */
export function addAppToResourceAttributesSetting(
  collector: NodeCollectorTracing,
): void {
  const attributes = Object.entries(collector.resource.attributes).map(
    ([name, value]) => `${name}=${encodeURIComponent(String(value))}`,
  );
  process.env[RESOURCE_ATTRIBUTES_SETTING] = [
    process.env[RESOURCE_ATTRIBUTES_SETTING],
    ...attributes,
  ]
    .filter(Boolean)
    .join(',');
}

/** The tracer started for an app with no Application Insights, while it runs. */
let started:
  | { tracerProvider: NodeTracerProvider; stopRecording: () => void }
  | undefined;

/**
 * Starts tracing for an app with no Application Insights, so the collector is
 * the one place its spans go: a tracer of its own, which keeps every trace,
 * whatever a caller's headers say, and sends nothing but spans. The app's own
 * span processors run first: they change a span as it starts, before anything is
 * sent. The HTTP instrumentation takes the app's own options as well as the
 * collector's.
 */
export function startTracingToNodeCollector(
  collector: NodeCollectorTracing,
  httpOptions: HttpInstrumentationConfig,
  spanProcessors: SpanProcessor[],
): void {
  const tracerProvider = new NodeTracerProvider({
    resource: defaultResource().merge(collector.resource),
    sampler: new AlwaysOnSampler(),
    spanProcessors: [...spanProcessors, collector.spanProcessor],
  });
  // The tracer every instrumentation records with, and the request context that
  // makes each outgoing call's span a child of the request's span, and passes
  // the trace on to the service called.
  tracerProvider.register();
  const stopRecording = registerInstrumentations({
    tracerProvider,
    instrumentations: [
      new HttpInstrumentation({ ...httpOptions, ...collector.httpOptions }),
      ...collector.instrumentations,
    ],
  });
  started = { tracerProvider, stopRecording };
}

/**
 * Stops recording calls, then sends the spans the tracer started above still
 * holds and shuts it down, as the monitor library does at its own shutdown.
 * Nothing when that tracer was never started: beside Application Insights, the
 * monitor library's shutdown sends the collector's spans too.
 */
export async function shutdownNodeCollectorTracing(): Promise<void> {
  if (!started) {
    return;
  }
  const { tracerProvider, stopRecording } = started;
  started = undefined;
  stopRecording();
  await tracerProvider.shutdown();
}
