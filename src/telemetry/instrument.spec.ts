import { readdirSync, readFileSync } from 'fs';
import type { IncomingMessage, RequestOptions } from 'http';
import { dirname, join } from 'path';
import { useAzureMonitor } from '@azure/monitor-opentelemetry';

// The set-up runs as its file loads and would start sending to Application
// Insights, so the libraries it calls are stand-ins: the tests read the options
// the set-up hands Azure Monitor, and nothing is sent.
jest.mock('@azure/monitor-opentelemetry', () => ({
  useAzureMonitor: jest.fn(),
}));
jest.mock('@opentelemetry/instrumentation', () => ({
  registerInstrumentations: jest.fn(),
}));
jest.mock('@opentelemetry/instrumentation-pino', () => ({
  PinoInstrumentation: jest.fn(),
}));

const CONNECTION_STRING =
  'InstrumentationKey=00000000-0000-0000-0000-000000000000';

/**
 * Application Insights keeps the span of every incoming call as a request
 * record. Kubernetes calls the health addresses once a minute and the health
 * test writes its own line, so the set-up tells the HTTP instrumentation to give
 * those calls no span, and every other call is recorded as before. The Azure
 * Monitor library's own call for its settings is not one of the app's outgoing
 * calls, so it gets no span either. Every trace is kept: the library's default
 * keeps at most 5 a second.
 */
describe('the telemetry set-up', () => {
  const connectionStringOfTheMachine =
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  let options: {
    instrumentationOptions: {
      http: {
        ignoreIncomingRequestHook: (request: IncomingMessage) => boolean;
        ignoreOutgoingRequestHook: (request: RequestOptions) => boolean;
      };
    };
    tracesPerSecond?: number;
    samplingRatio?: number;
  };

  beforeAll(async () => {
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = CONNECTION_STRING;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await import('./instrument');

    options = (useAzureMonitor as jest.Mock).mock.calls[0][0];
  });

  afterAll(() => {
    jest.restoreAllMocks();
    if (connectionStringOfTheMachine === undefined) {
      delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
    } else {
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING =
        connectionStringOfTheMachine;
    }
  });

  /** Whether the set-up leaves a call to this address without a request record. */
  const leavesOut = (url: string | undefined): boolean =>
    options.instrumentationOptions.http.ignoreIncomingRequestHook({
      url,
    } as IncomingMessage);

  it.each([
    '/health/startup',
    '/health/live',
    '/health/ready',
    '/health/ready?probe=1',
  ])('gives a call to %s no request record', (url) => {
    expect(leavesOut(url)).toBe(true);
  });

  it.each([
    '/v1/hello',
    '/v1/hello?next=/health/ready',
    '/v1/health-overview',
    '/health',
    '/health/readyz',
    '/health/ready/details',
  ])('keeps the request record of any other address: %s', (url) => {
    expect(leavesOut(url)).toBe(false);
  });

  it('keeps the request record of a call that names no address', () => {
    expect(leavesOut(undefined)).toBe(false);
  });

  /** Whether the set-up leaves an outgoing call with these options without a record. */
  const leavesOutOutgoing = (request: RequestOptions): boolean =>
    options.instrumentationOptions.http.ignoreOutgoingRequestHook(request);

  it.each([
    {
      hostname: 'settings.sdk.monitor.azure.com',
      path: '/AzMonSDKDynamicConfigurationChanges?namespaces=nodejs',
    },
    {
      hostname: 'settings.sdk.monitor.azure.com',
      path: '/AzMonSDKDynamicConfiguration?namespaces=nodejs',
    },
    { host: 'settings.sdk.monitor.azure.com', path: '/' },
  ])(
    'leaves the settings call of the monitor library out of the outgoing call records: %o',
    (request) => {
      expect(leavesOutOutgoing(request)).toBe(true);
    },
  );

  it.each([
    'api.example.com',
    'sdk.monitor.azure.com',
    'settings.sdk.monitor.azure.com.example.com',
    'localhost',
  ])(
    'keeps the outgoing call record of a call to any other address: %s',
    (hostname) => {
      expect(leavesOutOutgoing({ hostname, path: '/orders?page=2' })).toBe(
        false,
      );
    },
  );

  /**
   * The scripts of the exporter the monitor library sends with, as installed.
   * The settings address is not part of what the exporter exports, so the
   * set-up writes it out, and this reads the installed copy to see that the
   * library still uses it.
   */
  function scriptsOfTheInstalledExporter(): string[] {
    const library = dirname(require.resolve('@azure/monitor-opentelemetry'));
    const exporter = dirname(
      require.resolve('@azure/monitor-opentelemetry-exporter', {
        paths: [library],
      }),
    );
    return readdirSync(exporter, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.js'))
      .map((file) => readFileSync(join(exporter, file), 'utf8'));
  }

  it('leaves out the settings address the installed monitor library really uses', () => {
    expect(
      scriptsOfTheInstalledExporter().some((script) =>
        script.includes('"https://settings.sdk.monitor.azure.com"'),
      ),
    ).toBe(true);
  });

  it('keeps the outgoing call record of a call that names no address', () => {
    expect(leavesOutOutgoing({ path: '/' })).toBe(false);
  });

  it('keeps every trace, with no limit a second and no share left out', () => {
    expect(options.tracesPerSecond).toBe(0);
    expect(options.samplingRatio).toBeUndefined();
  });

  it('sets up Azure Monitor once, with the connection string and with HTTP calls still recorded', () => {
    expect(useAzureMonitor).toHaveBeenCalledTimes(1);
    expect(options).toEqual({
      azureMonitorExporterOptions: { connectionString: CONNECTION_STRING },
      instrumentationOptions: {
        http: {
          enabled: true,
          ignoreIncomingRequestHook: expect.any(Function),
          ignoreOutgoingRequestHook: expect.any(Function),
        },
      },
      tracesPerSecond: 0,
    });
  });
});
