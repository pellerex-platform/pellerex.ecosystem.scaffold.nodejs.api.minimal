import type { IncomingMessage } from 'http';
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
 * those calls no span, and every other call is recorded as before.
 */
describe('the telemetry set-up', () => {
  const connectionStringOfTheMachine =
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  let options: {
    instrumentationOptions: {
      http: {
        ignoreIncomingRequestHook: (request: IncomingMessage) => boolean;
      };
    };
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

  it('sets up Azure Monitor once, with the connection string and with HTTP calls still recorded', () => {
    expect(useAzureMonitor).toHaveBeenCalledTimes(1);
    expect(options).toEqual({
      azureMonitorExporterOptions: { connectionString: CONNECTION_STRING },
      instrumentationOptions: {
        http: {
          enabled: true,
          ignoreIncomingRequestHook: expect.any(Function),
        },
      },
    });
  });
});
