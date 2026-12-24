import { createServer, type Server } from 'http';
import { createServer as createTcpServer, Socket } from 'net';
import {
  type AppRun,
  CLIENT_SPAN,
  listenOnAFreePort,
  runTheApp,
  SERVER_SPAN,
  type SpanSent,
  startStandInCollector,
} from './node-collector.for-spec';

/**
 * An app made from the template on a shard that names its node collector, here
 * a stand-in collector on this machine, with no Application Insights, as on AWS.
 * One request through the app, which makes two outgoing calls, reaches the
 * collector over gRPC as the request's span and a span for each call, each
 * naming the app and its environment, and none holding a query string.
 */
describe('an app on a shard that names its node collector', () => {
  let collector: Awaited<ReturnType<typeof startStandInCollector>>;
  let calledService: Server;
  let calledServiceAddress: string;
  let run: AppRun;

  beforeAll(async () => {
    collector = await startStandInCollector();
    calledService = createServer((_request, answer) => answer.end('ok'));
    calledServiceAddress = `http://127.0.0.1:${await listenOnAFreePort(calledService)}`;

    run = await runTheApp(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`,
        CALLED_SERVICE_ADDRESS: calledServiceAddress,
      },
      ['/v1/calls-out?page=2&token=Value', '/health/live'],
    );
  }, 120_000);

  afterAll(async () => {
    collector.server.forceShutdown();
    await new Promise((resolve) => calledService.close(resolve));
  });

  const theRequestSpan = (): SpanSent | undefined =>
    collector.spans.find(
      (span) =>
        span.kind === SERVER_SPAN &&
        span.attributes['url.path'] === '/v1/calls-out',
    );

  /** The span of the app's call to this address, made while it answered the request. */
  const theCallSpan = (path: string): SpanSent | undefined =>
    collector.spans.find(
      (span) =>
        span.kind === CLIENT_SPAN &&
        span.parentSpanId === theRequestSpan()?.spanId &&
        span.attributes['url.full'] === `${calledServiceAddress}${path}`,
    );

  it('answers the request as it would with no collector', () => {
    expect(run.answers.map(({ status }) => status)).toEqual([200, 200]);
  });

  it('stops cleanly once the collector has taken the spans it still held', () => {
    expect(run.closeFailure).toBeNull();
  });

  it('sends the span of the request it answered to the collector over gRPC', () => {
    expect(theRequestSpan()?.attributes).toEqual(
      expect.objectContaining({
        'http.request.method': 'GET',
        'http.response.status_code': 200,
      }),
    );
  });

  it('sends the span of a call it made with fetch, as part of the request', () => {
    expect(theCallSpan('/orders')?.attributes).toEqual(
      expect.objectContaining({ 'http.response.status_code': 200 }),
    );
  });

  it('sends the span of a call it made with the http module, as part of the request', () => {
    expect(theCallSpan('/receipts')?.attributes).toEqual(
      expect.objectContaining({ 'http.response.status_code': 200 }),
    );
  });

  it('sends no query string in any span: not the request query, nor the query of a call', () => {
    expect(collector.spans.length).toBeGreaterThan(0);
    for (const span of collector.spans) {
      expect(span.attributes).not.toHaveProperty('url.query');
      expect(JSON.stringify(span.attributes)).not.toContain('Value');
    }
  });

  it('names the app and its environment on every span it sends', () => {
    expect(collector.spans.length).toBeGreaterThan(0);
    for (const span of collector.spans) {
      expect(span.app).toEqual(
        expect.objectContaining({
          'service.name': 'RepoUniqueNormalisedIdentifier',
          'deployment.environment': 'staging',
        }),
      );
    }
  });

  it('sends no span for a call to a health address', () => {
    expect(
      collector.spans.filter((span) =>
        String(span.attributes['url.path']).startsWith('/health'),
      ),
    ).toEqual([]);
  });
});

/**
 * The node collector's address is set, but the collector takes the connection
 * and never answers: the app sends its spans in the background, so every
 * request is answered as fast as with no collector, and the app still stops,
 * saying why its last spans were not sent. The app starts sending a batch a
 * millisecond after a span ends, so its sends are waiting on the collector while
 * it answers; each send waits up to 3 seconds here (OTEL_EXPORTER_OTLP_TIMEOUT),
 * 10 by default.
 */
describe('an app whose node collector does not answer', () => {
  /** How many requests the app answers while its sends wait on the collector. */
  const REQUESTS = 30;
  const collectorConnections: Socket[] = [];
  const collector = createTcpServer((connection) => {
    collectorConnections.push(connection);
  });
  let run: AppRun;

  beforeAll(async () => {
    const port = await listenOnAFreePort(collector);
    run = await runTheApp(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
        OTEL_BSP_SCHEDULE_DELAY: '1',
        OTEL_EXPORTER_OTLP_TIMEOUT: '3000',
      },
      Array.from({ length: REQUESTS }, () => '/v1/hello'),
    );
  }, 120_000);

  afterAll(async () => {
    for (const connection of collectorConnections) {
      connection.destroy();
    }
    await new Promise((resolve) => collector.close(resolve));
  });

  it('tried to send to the collector while it answered', () => {
    expect(collectorConnections.length).toBeGreaterThan(0);
  });

  it('answers every request', () => {
    expect(run.answers.map(({ status }) => status)).toEqual(
      Array.from({ length: REQUESTS }, () => 200),
    );
  });

  it('answers every request well within the time one send waits for the collector', () => {
    expect(
      Math.max(...run.answers.map(({ milliseconds }) => milliseconds)),
    ).toBeLessThan(1_000);
  });

  it('still stops, well within the 120 seconds the chart gives a pod to leave, saying why its last spans were not sent', () => {
    expect(run.closeMilliseconds).toBeLessThan(30_000);
    expect(run.closeFailure).toContain('DEADLINE_EXCEEDED');
  });
});
