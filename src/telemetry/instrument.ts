/**
 * NODE-D7 — first-party Azure Monitor OpenTelemetry. This module MUST be imported
 * before the NestJS/HTTP stack so the auto-instrumentation can patch the libraries
 * it loads. `main.ts` imports it on its very first line.
 *
 * The connection string comes from the tokenised
 * `<azure-app-insights-connection-string-in-{env}>` value in `config.{env}.json`
 * (or the `APPLICATIONINSIGHTS_CONNECTION_STRING` env var for local runs).
 *
 * When the chart gives the app the address of its shard's node collector, the
 * app's traces and log lines go there too, or there alone when it has no
 * connection string (node-collector.ts, node-collector-log-lines.ts). With no
 * address, nothing changes here.
 */
import type { IncomingMessage, RequestOptions } from 'http';
import {
  type AzureMonitorOpenTelemetryOptions,
  useAzureMonitor,
} from '@azure/monitor-opentelemetry';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import { isUnsubstitutedToken, loadConfigFile } from '../config/config-file';
import { HEALTH_PATHS } from '../health/health-paths';
import {
  addAppToResourceAttributesSetting,
  nodeCollectorTracing,
  startTracingToNodeCollector,
} from './node-collector';
import {
  SendLogLinesToNodeCollectorProcessor,
  startLogLinesToNodeCollector,
} from './node-collector-log-lines';
import { nameEachRequest } from './request-operation';

/**
 * Where the Azure Monitor library asks for its own settings, 5 to 15 seconds
 * after the app starts and then once an hour unless the answer sets another
 * pace (ONE_SETTINGS_CNAME in @azure/monitor-opentelemetry-exporter, which the
 * library does not export, so it is written out here; a test checks the
 * installed library still uses it). The library leaves its own posts of
 * telemetry out of the records, but not this call, which would otherwise be
 * recorded as one of the app's outgoing calls, with its query string.
 */
const MONITOR_SETTINGS_HOST = 'settings.sdk.monitor.azure.com';

/**
 * The app's own name, which every record it sends to Application Insights
 * carries as its cloud role: the repository's normalised name, which the
 * platform writes over this token when it makes the app. The Go template names
 * its app the same way (main.go serviceName), and the Java template its role
 * (applicationinsights.json role.name). Without it the library names every app
 * unknown_service:node. The library's own counts of what it has sent carry no
 * cloud role at all, whatever the name, so they are the one exception.
 */
const SERVICE_NAME = 'RepoUniqueNormalisedIdentifier';

/** A span processor, in the form the monitor library takes them. */
type SpanProcessor = NonNullable<
  AzureMonitorOpenTelemetryOptions['spanProcessors']
>[number];

/**
 * The span attributes that hold the whole address of an outgoing call, which
 * the monitor library sends as the address of its outgoing call record:
 * url.full, which the HTTP instrumentation writes, and http.url, the older name
 * the Azure SDK still writes for its own calls (OpenTelemetry's semantic
 * conventions own both names).
 */
const CALLED_ADDRESS_ATTRIBUTES = ['url.full', 'http.url'];

/**
 * Takes the query text (the part of an address after the question mark) off the
 * address of every outgoing call record, as the .NET and Java templates do: a
 * query can carry values the caller or the platform's gateway adds to a call,
 * and no log holds a query string (the scaffold safe defaults, decided
 * 2026-11-29, plan step 441). The call itself still goes out with its query, and
 * the record keeps its name (the method and the path), its answer and its
 * timing. It runs as each span starts: the instrumentations write the address
 * when they start the span, and the span can still be changed then, so every
 * record made from it is sent without the query. Not as the span ends: the
 * tracing library marks its hook for a span that is ending as experimental. A
 * request record needs nothing: the library builds its address from the path
 * alone.
 */
const queryTextRemovingSpanProcessor: SpanProcessor = {
  onStart(span) {
    for (const key of CALLED_ADDRESS_ATTRIBUTES) {
      const address = span.attributes[key];
      if (typeof address === 'string' && address.includes('?')) {
        span.setAttribute(key, address.slice(0, address.indexOf('?')));
      }
    }
  },
  onEnd: () => undefined,
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

function resolveConnectionString(): string {
  const fromEnv = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  if (fromEnv) {
    return fromEnv;
  }
  const file = loadConfigFile();
  return file?.azure?.applicationInsights?.connectionString || '';
}

/**
 * Whether a call the app answers is to one of the health addresses, matched
 * whole, without its query. Such a call gets no span, and so no request record:
 * Application Insights keeps the span of every incoming call as a request
 * record, and the health test writes its own line. Nothing done while such a
 * call is answered gets a span either.
 */
function isHealthCall(request: IncomingMessage): boolean {
  return HEALTH_PATHS.has((request.url ?? '').split('?')[0]);
}

const connectionString = resolveConnectionString();

/**
 * What sending to the shard's node collector adds (node-collector.ts), when the
 * chart gives the app the collector's address, and undefined when it gives none:
 * then nothing below sends OTLP, and Application Insights is set up exactly as
 * it would be without the collector.
 */
const nodeCollector = nodeCollectorTracing(SERVICE_NAME);

if (connectionString && !isUnsubstitutedToken(connectionString)) {
  // A call to a health address gets no span (isHealthCall). The library's own
  // call for its settings gets no span either, so it is not recorded as an
  // outgoing call of the app; every other outgoing call is. These options take
  // the place of the library's own for HTTP, which only say `enabled`, so
  // `enabled` is said again: without it no HTTP call at all would be recorded.
  // With the node collector, a request's span also leaves its query text off.
  const httpInstrumentationOptions = {
    enabled: true,
    ignoreIncomingRequestHook: isHealthCall,
    ignoreOutgoingRequestHook: (request: RequestOptions) =>
      (request.hostname ?? request.host) === MONITOR_SETTINGS_HOST,
    ...nodeCollector?.httpOptions,
  };
  // Every record names the app by its own name. The library reads the name
  // from OTEL_SERVICE_NAME, OpenTelemetry's setting for it, as it is set up, so
  // the name is set here first, in one plain assignment: the token is the one
  // source, and a value set anywhere else (the chart, a developer's machine) is
  // replaced. The setting adds the name to what the library already describes
  // the app with; a resource given in code would take the place of all of it,
  // and needs a package of its own.
  process.env.OTEL_SERVICE_NAME = SERVICE_NAME;
  // With the node collector, every span names the app's environment as well as
  // its name, as the spans the collector gets must. Each line and span it gets
  // also names the request it was made in.
  if (nodeCollector) {
    addAppToResourceAttributesSetting(nodeCollector);
    nameEachRequest();
  }
  useAzureMonitor({
    azureMonitorExporterOptions: { connectionString },
    instrumentationOptions: { http: httpInstrumentationOptions },
    // Every trace is kept (telemetry keeps every row, decided 2026-11-06). The
    // library's default keeps at most 5 traces a second and drops the rest, so a
    // busy app would lose most of its request records. 0 turns that limit off,
    // and the library then keeps samplingRatio of the traces, which is 1 unless
    // set: every one.
    tracesPerSecond: 0,
    // Outgoing call records are sent without the query text of their address.
    // With the node collector, every span also goes there, after that processor
    // has run.
    spanProcessors: [
      queryTextRemovingSpanProcessor,
      ...(nodeCollector ? [nodeCollector.spanProcessor] : []),
    ],
    // With the node collector, every log line goes there as well.
    ...(nodeCollector && {
      logRecordProcessors: [
        new SendLogLinesToNodeCollectorProcessor(nodeCollector.endpoint),
      ],
    }),
  });
  // Bridge pino → OpenTelemetry logs: every pino record is ALSO emitted to the
  // logs pipeline useAzureMonitor registered, so application logs land in App
  // Insights alongside traces/metrics (the Serilog ApplicationInsights sink
  // equivalent — first-party, in-process, no collector). The instrumentation
  // additionally injects trace_id/span_id into each pino line (log↔trace
  // correlation). Must be registered BEFORE nestjs-pino loads pino.
  // With the node collector, the calls made with fetch and to the database are
  // recorded as well: the collector's dependency map draws the app's calls from
  // their spans.
  registerInstrumentations({
    instrumentations: [
      new PinoInstrumentation(),
      ...(nodeCollector?.instrumentations ?? []),
    ],
  });
  // eslint-disable-next-line no-console
  console.log(
    '[telemetry] Azure Monitor OpenTelemetry initialised (traces+metrics+logs)',
  );
  if (nodeCollector) {
    // eslint-disable-next-line no-console
    console.log(
      `[telemetry] traces and log lines also sent to the node collector at ${nodeCollector.endpoint}`,
    );
  }
} else if (nodeCollector) {
  // No Application Insights: the node collector is the one place the app's
  // spans and log lines go. A call to a health address gets no span here either,
  // and an outgoing call's span leaves the query text of its address off.
  nameEachRequest();
  startTracingToNodeCollector(
    nodeCollector,
    { ignoreIncomingRequestHook: isHealthCall },
    [queryTextRemovingSpanProcessor],
  );
  startLogLinesToNodeCollector(nodeCollector);
  // eslint-disable-next-line no-console
  console.log(
    `[telemetry] traces and log lines sent to the node collector at ${nodeCollector.endpoint}, with no App Insights connection string`,
  );
} else {
  // eslint-disable-next-line no-console
  console.log(
    '[telemetry] no App Insights connection string and no node collector address configured: telemetry disabled',
  );
}
