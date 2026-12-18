/**
 * NODE-D7 — first-party Azure Monitor OpenTelemetry. This module MUST be imported
 * before the NestJS/HTTP stack so the auto-instrumentation can patch the libraries
 * it loads. `main.ts` imports it on its very first line.
 *
 * The connection string comes from the tokenised
 * `<azure-app-insights-connection-string-in-{env}>` value in `config.{env}.json`
 * (or the `APPLICATIONINSIGHTS_CONNECTION_STRING` env var for local runs).
 */
import type { IncomingMessage, RequestOptions } from 'http';
import { useAzureMonitor } from '@azure/monitor-opentelemetry';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import { isUnsubstitutedToken, loadConfigFile } from '../config/config-file';
import { HEALTH_PATHS } from '../health/health-paths';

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

function resolveConnectionString(): string {
  const fromEnv = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  if (fromEnv) {
    return fromEnv;
  }
  const file = loadConfigFile();
  return file?.azure?.applicationInsights?.connectionString || '';
}

const connectionString = resolveConnectionString();

if (connectionString && !isUnsubstitutedToken(connectionString)) {
  // A call to a health address gets no span, and so no request record:
  // Application Insights keeps the span of every incoming call as a request
  // record, and the health test writes its own line. Nothing done while such a
  // call is answered gets a span either. The address is matched whole, without
  // its query. The library's own call for its settings gets no span either, so
  // it is not recorded as an outgoing call of the app; every other outgoing call
  // is. These options take the place of the library's own for HTTP, which only
  // say `enabled`, so `enabled` is said again: without it no HTTP call at all
  // would be recorded.
  const httpInstrumentationOptions = {
    enabled: true,
    ignoreIncomingRequestHook: (request: IncomingMessage) =>
      HEALTH_PATHS.has((request.url ?? '').split('?')[0]),
    ignoreOutgoingRequestHook: (request: RequestOptions) =>
      (request.hostname ?? request.host) === MONITOR_SETTINGS_HOST,
  };
  useAzureMonitor({
    azureMonitorExporterOptions: { connectionString },
    instrumentationOptions: { http: httpInstrumentationOptions },
    // Every trace is kept (telemetry keeps every row, decided 2026-11-06). The
    // library's default keeps at most 5 traces a second and drops the rest, so a
    // busy app would lose most of its request records. 0 turns that limit off,
    // and the library then keeps samplingRatio of the traces, which is 1 unless
    // set: every one.
    tracesPerSecond: 0,
  });
  // Bridge pino → OpenTelemetry logs: every pino record is ALSO emitted to the
  // logs pipeline useAzureMonitor registered, so application logs land in App
  // Insights alongside traces/metrics (the Serilog ApplicationInsights sink
  // equivalent — first-party, in-process, no collector). The instrumentation
  // additionally injects trace_id/span_id into each pino line (log↔trace
  // correlation). Must be registered BEFORE nestjs-pino loads pino.
  registerInstrumentations({
    instrumentations: [new PinoInstrumentation()],
  });
  // eslint-disable-next-line no-console
  console.log(
    '[telemetry] Azure Monitor OpenTelemetry initialised (traces+metrics+logs)',
  );
} else {
  // eslint-disable-next-line no-console
  console.log(
    '[telemetry] no App Insights connection string configured — telemetry disabled',
  );
}
