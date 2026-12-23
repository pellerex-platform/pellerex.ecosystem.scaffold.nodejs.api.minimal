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
// These tests set Application Insights up with no node collector address, so
// the collector's part adds nothing. The node collector's own tests are in
// node-collector.spec.ts and the files beside it.
jest.mock('./node-collector', () => ({
  nodeCollectorTracing: () => undefined,
  startTracingToNodeCollector: jest.fn(),
}));

const CONNECTION_STRING =
  'InstrumentationKey=00000000-0000-0000-0000-000000000000';

/**
 * A name set outside the app, as a chart or a developer's machine could set
 * one.
 */
const SERVICE_NAME_SET_OUTSIDE_THE_APP = 'a-name-set-outside-the-app';

/**
 * Application Insights keeps the span of every incoming call as a request
 * record. Kubernetes calls the health addresses once a minute and the health
 * test writes its own line, so the set-up tells the HTTP instrumentation to give
 * those calls no span, and every other call is recorded as before. The Azure
 * Monitor library's own call for its settings is not one of the app's outgoing
 * calls, so it gets no span either. Every trace is kept: the library's default
 * keeps at most 5 a second. An outgoing call record is sent without the query
 * text of its address, as in the .NET and Java templates: no log holds a query
 * string. Every record names the app by its own name, the name the platform
 * gives its repository.
 */
describe('the telemetry set-up', () => {
  const connectionStringOfTheMachine =
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  const serviceNameOfTheMachine = process.env.OTEL_SERVICE_NAME;
  /** The app name the monitor library reads as it is set up. */
  let serviceNameWhenSetUp: string | undefined;
  let options: {
    instrumentationOptions: {
      http: {
        ignoreIncomingRequestHook: (request: IncomingMessage) => boolean;
        ignoreOutgoingRequestHook: (request: RequestOptions) => boolean;
      };
    };
    tracesPerSecond?: number;
    samplingRatio?: number;
    spanProcessors?: unknown[];
  };

  beforeAll(async () => {
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = CONNECTION_STRING;
    process.env.OTEL_SERVICE_NAME = SERVICE_NAME_SET_OUTSIDE_THE_APP;
    (useAzureMonitor as jest.Mock).mockImplementation(() => {
      serviceNameWhenSetUp = process.env.OTEL_SERVICE_NAME;
    });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await import('./instrument');

    options = (useAzureMonitor as jest.Mock).mock.calls[0][0];
  });

  /** Puts an environment setting back as the machine had it. */
  const putBack = (name: string, value: string | undefined): void => {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };

  afterAll(() => {
    jest.restoreAllMocks();
    putBack(
      'APPLICATIONINSIGHTS_CONNECTION_STRING',
      connectionStringOfTheMachine,
    );
    putBack('OTEL_SERVICE_NAME', serviceNameOfTheMachine);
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
    '/health/database',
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
   * The folder of the installed monitor library: the packages it brings are
   * found from there.
   */
  const monitorLibraryFolder = dirname(
    require.resolve('@azure/monitor-opentelemetry'),
  );

  /**
   * The scripts of the exporter the monitor library sends with, as installed.
   * The settings address is not part of what the exporter exports, so the
   * set-up writes it out, and this reads the installed copy to see that the
   * library still uses it.
   */
  function scriptsOfTheInstalledExporter(): string[] {
    const exporter = dirname(
      require.resolve('@azure/monitor-opentelemetry-exporter', {
        paths: [monitorLibraryFolder],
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

  /**
   * The attributes a span is sent with, once the tracing library has run it
   * through the set-up's span processors: a span the library starts with these
   * attributes and ends at once, read once the library has flushed what it
   * sends. The tracing library is the one the installed monitor library brings,
   * found through it, and it is shut down afterwards.
   */
  async function attributesSentFor(
    attributes: Record<string, string | number>,
  ): Promise<Record<string, unknown>> {
    const tracing = require(
      require.resolve('@opentelemetry/sdk-trace-base', {
        paths: [monitorLibraryFolder],
      }),
    );
    const sent = new tracing.InMemorySpanExporter();
    const provider = new tracing.BasicTracerProvider({
      spanProcessors: [
        ...(options.spanProcessors ?? []),
        new tracing.SimpleSpanProcessor(sent),
      ],
    });
    provider
      .getTracer('instrument.spec')
      .startSpan('GET', { attributes })
      .end();
    await provider.forceFlush();
    const [span] = sent.getFinishedSpans();
    await provider.shutdown();
    return span.attributes;
  }

  it.each([
    [
      'https://api.example.com/v1/orders?page=2&token=Value',
      'https://api.example.com/v1/orders',
    ],
    ['http://orders:8080/v1/orders?Key=Value', 'http://orders:8080/v1/orders'],
    [
      'https://receipts.example.com/orders/42.pdf?sig=REDACTED#page=1',
      'https://receipts.example.com/orders/42.pdf',
    ],
    ['https://api.example.com/v1/orders?', 'https://api.example.com/v1/orders'],
  ])(
    'sends an outgoing call record with its address up to the question mark when the app calls %s',
    async (calledAddress, addressSent) => {
      const sent = await attributesSentFor({ 'url.full': calledAddress });

      expect(sent['url.full']).toBe(addressSent);
    },
  );

  it('sends an outgoing call record without the query text when the Azure SDK writes the address under its older name', async () => {
    const sent = await attributesSentFor({
      'http.url': 'https://receipts.example.com/orders/42.pdf?sig=REDACTED',
    });

    expect(sent['http.url']).toBe('https://receipts.example.com/orders/42.pdf');
  });

  it.each([
    'https://api.example.com/v1/orders',
    'https://api.example.com/v1/orders#top',
  ])(
    'sends an outgoing call record with its address as it was when the address has no query text: %s',
    async (calledAddress) => {
      const sent = await attributesSentFor({ 'url.full': calledAddress });

      expect(sent['url.full']).toBe(calledAddress);
    },
  );

  it('keeps the method, the server, the port and the answer of an outgoing call record when its query text is taken off', async () => {
    const call = {
      'http.request.method': 'GET',
      'server.address': 'api.example.com',
      'server.port': 443,
      'http.response.status_code': 200,
    };

    const sent = await attributesSentFor({
      ...call,
      'url.full': 'https://api.example.com/v1/orders?page=2',
    });

    expect(sent).toEqual({
      ...call,
      'url.full': 'https://api.example.com/v1/orders',
    });
  });

  it('names the app in every record by the name the platform gives its repository, in place of a name set outside the app', () => {
    expect(serviceNameWhenSetUp).toBe('RepoUniqueNormalisedIdentifier');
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
      spanProcessors: [
        expect.objectContaining({ onStart: expect.any(Function) }),
      ],
    });
  });
});
