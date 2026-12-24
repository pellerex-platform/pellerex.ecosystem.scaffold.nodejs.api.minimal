import { createServer, type Server } from 'http';
import { createServer as createTcpServer, Socket } from 'net';
import {
  type AppRun,
  CLIENT_SPAN,
  LAST_RECORDS_NOT_SENT,
  type LineSent,
  listenOnAFreePort,
  LONGEST_ANSWER_MS,
  LONGEST_STOP_MS,
  MOST_BYTES_IN_ONE_CALL,
  runTheApp,
  SERVER_SPAN,
  type SpanSent,
  type StandInCollector,
  startStandInCollector,
} from './node-collector.for-spec';

/**
 * An app made from the template on a shard that names its node collector, with
 * no Application Insights, as on AWS: its log lines reach the collector with the
 * names the Logs page reads, and every record made in a request names that
 * request by its route.
 */
describe('the log lines of an app on a shard that names its node collector', () => {
  let collector: StandInCollector;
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
      [
        '/v1/orders/42?page=2&token=Value',
        '/v1/hello',
        '/v1/caught',
        '/v1/no-such-address/42',
        '/health/live',
      ],
    );
  }, 120_000);

  afterAll(async () => {
    collector.server.forceShutdown();
    await new Promise((resolve) => calledService.close(resolve));
  });

  const findLines = (text: string): LineSent[] =>
    collector.lines.filter((line) => line.text === text);

  /** The line the app writes as a request to this address ends. */
  const findRequestLine = (path: string): LineSent | undefined =>
    collector.lines.find((line) => line.attributes.RequestPath === path);

  /** The span of the app's request to this address. */
  const findRequestSpan = (path: string): SpanSent | undefined =>
    collector.spans.find(
      (span) =>
        span.kind === SERVER_SPAN && span.attributes['url.path'] === path,
    );

  it('answers every request as it would with no collector, and stops cleanly', () => {
    expect(run.answers.map(({ status }) => status)).toEqual([
      200, 200, 200, 404, 200,
    ]);
    expect(run.closeFailure).toBeNull();
  });

  it('sends a line written in a request once, with its text, level, correlation id, request, trace and app', () => {
    const request = findRequestSpan('/v1/orders/42');

    expect(request).toBeDefined();
    expect(findLines('an order was read')).toEqual([
      {
        level: 'info',
        text: 'an order was read',
        traceId: request?.traceId,
        spanId: request?.spanId,
        attributes: {
          'service.name': 'NestJS API (staging)',
          'service.version': '1.0.0',
          'deployment.environment': 'staging',
          req: { method: 'GET', url: '/v1/orders/42' },
          CorrelationId: 'tezt-correlation-id',
          context: 'Routes',
          RequestOperation: 'GET /v1/orders/{id}',
        },
        app: expect.objectContaining({
          'service.name': 'RepoUniqueNormalisedIdentifier',
          'deployment.environment': 'staging',
        }),
      },
    ]);
  });

  it('sends the line of a finished request with every name the Logs page reads', () => {
    const line = findRequestLine('/v1/orders/42');

    expect(line?.traceId).toBe(findRequestSpan('/v1/orders/42')?.traceId);
    expect(line?.attributes).toEqual(
      expect.objectContaining({
        RequestOperation: 'GET /v1/orders/{id}',
        CorrelationId: 'tezt-correlation-id',
        RequestMethod: 'GET',
        RequestPath: '/v1/orders/42',
        StatusCode: 200,
        Elapsed: expect.any(Number),
        Environment: 'staging',
        UserAgent: '',
        ClientIPAddress: '127.0.0.1',
        ClientPort: expect.any(String),
        Port: expect.any(String),
        MachineName: expect.any(String),
      }),
    );
  });

  it('names the request in its own span, and in the span of each call it makes with fetch, with the http module and to the database', () => {
    const request = findRequestSpan('/v1/orders/42');
    const callsMade = collector.spans.filter(
      (span) =>
        span.kind === CLIENT_SPAN && span.parentSpanId === request?.spanId,
    );

    expect(
      callsMade.map(
        ({ attributes }) =>
          attributes['url.full'] ?? attributes['db.system.name'],
      ),
    ).toEqual([
      `${calledServiceAddress}/orders`,
      `${calledServiceAddress}/receipts`,
      'microsoft.sql_server',
    ]);
    for (const span of [request, ...callsMade]) {
      expect(span?.attributes.RequestOperation).toBe('GET /v1/orders/{id}');
    }
  });

  it('leaves the name of the span itself as it was', () => {
    expect(findRequestSpan('/v1/orders/42')?.name).toBe('GET');
  });

  it('names a request to an address with no id by that address', () => {
    expect(findRequestLine('/v1/hello')?.attributes.RequestOperation).toBe(
      'GET /v1/hello',
    );
    expect(findRequestSpan('/v1/hello')?.attributes.RequestOperation).toBe(
      'GET /v1/hello',
    );
  });

  it('names a request that matches no route by its method alone', () => {
    const path = '/v1/no-such-address/42';

    expect(findRequestLine(path)?.attributes.RequestOperation).toBe('GET');
    expect(findRequestSpan(path)?.attributes.RequestOperation).toBe('GET');
  });

  it('names a health call on the line written while it is answered, which belongs to no trace', () => {
    const lines = findLines('the app was asked for its health');

    expect(lines.map(({ attributes }) => attributes.RequestOperation)).toEqual([
      'GET /health/live',
    ]);
    expect(lines[0].traceId).toBeUndefined();
  });

  it('sends no span for a health call, nor for a call the app makes while it answers one', () => {
    expect(collector.spans.length).toBeGreaterThan(0);
    expect(
      collector.spans.filter((span) => JSON.stringify(span).includes('health')),
    ).toEqual([]);
  });

  it('sends a line written outside a request, naming no request', () => {
    const [line, ...others] = findLines('the app started');

    expect(others).toEqual([]);
    expect(line.attributes.context).toBe('Bootstrap');
    expect(line.attributes).not.toHaveProperty('RequestOperation');
    expect(line.traceId).toBeUndefined();
  });

  it('sends no line below the lowest level', () => {
    expect(findLines('a line below the lowest level')).toEqual([]);
  });

  it('sends an exception the app caught and logged with its type, message and stack', () => {
    const [line] = findLines('the order has no lines');

    expect(line.level).toBe('error');
    expect(line.attributes).toEqual(
      expect.objectContaining({
        'exception.type': 'TypeError',
        'exception.message': 'the order has no lines',
        'exception.stacktrace': expect.stringMatching(
          /^TypeError: the order has no lines\n\s+at Routes\.caught/,
        ),
        RequestOperation: 'GET /v1/caught',
      }),
    );
  });

  it('sends no query text in any line or span', () => {
    expect(JSON.stringify(collector.lines)).not.toMatch(/token|Value|page=2/);
    expect(JSON.stringify(collector.spans)).not.toMatch(/token|Value|page=2/);
  });

  it('leaves the lines on the console as they are, without the request name or a trace id', () => {
    const written = run.consoleLines
      .filter((line) => line.includes('"msg":"an order was read"'))
      .map((line) => Object.keys(JSON.parse(line)));

    expect(written).toEqual([
      [
        'level',
        'time',
        'service.name',
        'service.version',
        'deployment.environment',
        'req',
        'CorrelationId',
        'context',
        'msg',
      ],
    ]);
  });
});

/**
 * A caller can put a broken character into an address, and an app can write one
 * into a line. The stand-in refuses a call that holds a text that is not valid
 * UTF-8, with every record in it, so one broken text would lose the records beside
 * it.
 */
describe('a broken character', () => {
  const BROKEN_TEXT_AS_SENT = 'an order with a broken \ufffd character';
  let collector: StandInCollector;
  let run: AppRun;

  beforeAll(async () => {
    collector = await startStandInCollector();
    run = await runTheApp(
      { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}` },
      ['/v1/%ff', '/v1/broken-text'],
    );
  }, 120_000);

  afterAll(() => collector.server.forceShutdown());

  it('in a line leaves the lines beside it unchanged, and is sent as the replacement character', () => {
    const written = ['the line before', BROKEN_TEXT_AS_SENT, 'the line after'];
    const lines = collector.lines.filter(({ text }) =>
      written.includes(String(text)),
    );

    expect(collector.refusals).toEqual([]);
    expect(lines.map(({ text }) => text)).toEqual(written);
    expect(lines.map(({ attributes }) => attributes.note)).toEqual([
      undefined,
      BROKEN_TEXT_AS_SENT,
      undefined,
    ]);
    expect(
      collector.calls.filter(({ records }) =>
        lines.every((line) => records.includes(line)),
      ),
    ).toHaveLength(1);
  });

  it('on a span is sent as the replacement character too', () => {
    const span = collector.spans.find(
      ({ attributes }) => attributes['url.path'] === '/v1/broken-text',
    );

    expect(span?.attributes.note).toBe(BROKEN_TEXT_AS_SENT);
  });

  it('in an address is refused by the app, and the span of the call names no route', () => {
    const span = collector.spans.find(
      ({ attributes }) => attributes['url.path'] === '/v1/%ff',
    );

    expect(run.answers.map(({ status }) => status)).toEqual([400, 200]);
    expect(span?.attributes.RequestOperation).toBe('GET');
  });
});

/**
 * 512 records in a row, each with a stack of over 40,000 characters: what the
 * libraries by themselves would put in one call, which the collector would
 * refuse whole. The stand-in refuses a call of over 4 MB, as the real one does.
 */
describe('a burst of exceptions with long stacks', () => {
  const BURST = 512;
  const LONGEST_STACK_BYTES = 32_768;
  let collector: StandInCollector;
  let run: AppRun;

  beforeAll(async () => {
    collector = await startStandInCollector();
    run = await runTheApp(
      { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}` },
      ['/v1/burst-of-errors', '/v1/burst-of-spans'],
    );
  }, 120_000);

  afterAll(() => collector.server.forceShutdown());

  /** Whether a stack that was sent was cut at its limit. */
  const isCutAtTheLimit = (stack: unknown): boolean =>
    Buffer.byteLength(String(stack)) === LONGEST_STACK_BYTES &&
    String(stack).startsWith('Error: the burst\n    at a very deep call\n') &&
    String(stack).endsWith('[cut]');

  it('reaches the collector as every one of its log lines, each stack cut at its limit', () => {
    const lines = collector.lines.filter(({ text }) => text === 'the burst');

    expect(lines).toHaveLength(BURST);
    expect(
      lines.every(({ attributes }) =>
        isCutAtTheLimit(attributes['exception.stacktrace']),
      ),
    ).toBe(true);
  });

  it('reaches the collector as every one of its spans, each stack cut at its limit', () => {
    const spans = collector.spans.filter(
      ({ name }) => name === 'a step of the burst',
    );

    expect(spans).toHaveLength(BURST);
    expect(
      spans.every(({ events }) =>
        isCutAtTheLimit(events[0].attributes['exception.stacktrace']),
      ),
    ).toBe(true);
  });

  it('goes in calls of at most 50 records, none larger than the collector takes', () => {
    expect(
      Math.max(...collector.calls.map(({ records }) => records.length)),
    ).toBeLessThanOrEqual(50);
    expect(
      Math.max(...collector.calls.map(({ bytes }) => bytes)),
    ).toBeLessThanOrEqual(MOST_BYTES_IN_ONE_CALL);
    expect(run.closeFailure).toBeNull();
  });
});

/**
 * The collector takes the connection and never answers, so each call to it waits
 * 10 seconds. The burst fills more than 10 calls: sent one after another as the
 * app stops, they would hold it for longer than the chart gives a pod to leave.
 */
describe('an app that holds many log lines for a collector that does not answer', () => {
  const connections: Socket[] = [];
  const collector = createTcpServer((connection) => {
    connections.push(connection);
  });
  let run: AppRun;

  beforeAll(async () => {
    const port = await listenOnAFreePort(collector);
    run = await runTheApp(
      { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` },
      ['/v1/burst-of-errors', ...Array.from({ length: 30 }, () => '/v1/hello')],
    );
  }, 120_000);

  afterAll(async () => {
    connections.forEach((connection) => connection.destroy());
    await new Promise((resolve) => collector.close(resolve));
  });

  it('answers every request while its sends wait for the collector, none of them slowed', () => {
    const [, ...afterTheBurst] = run.answers;

    expect(connections.length).toBeGreaterThan(0);
    expect(run.answers.every(({ status }) => status === 200)).toBe(true);
    expect(
      Math.max(...afterTheBurst.map(({ milliseconds }) => milliseconds)),
    ).toBeLessThan(LONGEST_ANSWER_MS);
  });

  it('stops without waiting for each call it still has to make, saying why its last records were not sent', () => {
    expect(run.closeMilliseconds).toBeLessThan(LONGEST_STOP_MS);
    expect(run.closeFailure).toMatch(LAST_RECORDS_NOT_SENT);
  });

  it('writes no line about the failed sends', () => {
    expect(
      run.consoleLines.filter((line) =>
        /DEADLINE_EXCEEDED|collector did not/.test(line),
      ),
    ).toEqual([]);
  });
});
