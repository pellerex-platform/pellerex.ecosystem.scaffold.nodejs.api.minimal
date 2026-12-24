import { context, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import diagnosticsChannel from 'diagnostics_channel';
import { nodeCollectorTracing } from './node-collector';

// The exporters are stand-ins, so the tests see whether one is ever made.
jest.mock('@opentelemetry/exporter-logs-otlp-grpc', () => ({
  OTLPLogExporter: jest.fn(),
}));
jest.mock('@opentelemetry/exporter-trace-otlp-grpc', () => ({
  OTLPTraceExporter: jest.fn(),
}));

/**
 * The connection string of an app made without Application Insights, in the form
 * EngineeringOps writes it. The set-up reads the environment before the app's
 * settings file, so the tests hold whatever that file says.
 */
const NO_CONNECTION_STRING = '<no-connection-string-placeholder>';

/** Puts an environment setting back as the machine had it. */
function putBack(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/**
 * The chart leaves OTEL_EXPORTER_OTLP_ENDPOINT out of the pod while
 * nodeCollectorEndpoint is empty, which it is in every values file until a
 * shard sets it: then the app makes no exporter, so it tries no connection and
 * sends no OTLP at all. This app has no Application Insights either, so it
 * records nothing.
 */
describe('an app on a shard that names no node collector', () => {
  const settingsOfTheMachine = Object.fromEntries(
    [
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'APPLICATIONINSIGHTS_CONNECTION_STRING',
      'APP_ENV',
    ].map((name) => [name, process.env[name]]),
  );
  let linesWritten: string[];

  beforeAll(async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = NO_CONNECTION_STRING;
    process.env.APP_ENV = 'staging';
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(diagnosticsChannel, 'subscribe');

    await import('./instrument');

    linesWritten = log.mock.calls.map((call) => String(call[0]));
  });

  afterAll(() => {
    jest.restoreAllMocks();
    for (const [name, value] of Object.entries(settingsOfTheMachine)) {
      putBack(name, value);
    }
  });

  it('makes no exporter, so it tries no connection', () => {
    expect(OTLPTraceExporter).not.toHaveBeenCalled();
  });

  it('makes no exporter for log lines, and starts no pipeline that takes them', () => {
    expect(OTLPLogExporter).not.toHaveBeenCalled();
    expect(logs.getLogger('test').enabled({ context: context.active() })).toBe(
      false,
    );
  });

  it('names no request, so Fastify runs no hook of the telemetry', () => {
    expect(diagnosticsChannel.subscribe).not.toHaveBeenCalled();
  });

  it('records nothing, with neither Application Insights nor a node collector', () => {
    expect(trace.getTracer('test').startSpan('a call').isRecording()).toBe(
      false,
    );
    expect(linesWritten).toEqual([
      '[telemetry] no App Insights connection string and no node collector address configured: telemetry disabled',
    ]);
  });

  it.each(['', '   '])('takes an address of %j as no address', (address) => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = address;

    expect(nodeCollectorTracing('RepoUniqueNormalisedIdentifier')).toBe(
      undefined,
    );
    expect(OTLPTraceExporter).not.toHaveBeenCalled();
  });
});
