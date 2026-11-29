import { createServer, request } from 'http';
import type { AddressInfo } from 'net';
import type { DestinationStream } from 'pino';
import pinoHttp, { Options } from 'pino-http';
import { buildLoggerOptions, takeOrMakeCorrelationId } from './logger-options';

// Written out on purpose: the platform's proxy sends the header and the portal's
// Logs tab reads the log field by these exact names, so a rename must fail a test.
const HEADER = 'x-correlation-id';
const LOG_FIELD = 'CorrelationId';

const NEW_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

describe('takeOrMakeCorrelationId', () => {
  it('takes an id of letters, digits, hyphens, underscores and dots as sent', () => {
    // One of every kind of character an id may hold, with both ends of each range
    const sent = 'azAZ09-_.Order-42';

    expect(takeOrMakeCorrelationId(sent)).toBe(sent);
  });

  it('takes an id of 128 characters as sent', () => {
    const sent = 'a'.repeat(128);

    expect(takeOrMakeCorrelationId(sent)).toBe(sent);
  });

  it('takes the first id when the header arrives as a list', () => {
    expect(takeOrMakeCorrelationId(['order-42', 'order-43'])).toBe('order-42');
  });

  it('makes a new id for a call that sends none', () => {
    expect(takeOrMakeCorrelationId(undefined)).toMatch(NEW_ID);
  });

  it.each([
    '',
    ' ',
    'a'.repeat(129),
    'abc def',
    'abc,abc',
    'abc, abc',
    'abc\ndef',
    'abc\n',
    'abcïdef',
    '<script>',
    // The characters just outside each range an id may hold
    'abc/def',
    'abc:def',
    'abc@def',
    'abc[def',
    'abc`def',
    'abc{def',
  ])('replaces an id that is not safe to log: %j', (sent) => {
    expect(takeOrMakeCorrelationId(sent)).toMatch(NEW_ID);
  });
});

describe('the request logger', () => {
  type Line = Record<string, unknown>;

  /**
   * Serves one request through pino-http built from the template's own options,
   * the way nestjs-pino builds it, and returns the id on the reply with every
   * line the request wrote. The handler writes one line of its own.
   */
  async function serve(
    sent?: string,
    idAlreadyOnTheRequest?: string,
    path = '/v1/hello?page=2',
    otherHeaders: Record<string, string> = {},
  ): Promise<{
    onReply: string | undefined;
    written: string[];
    lines: Line[];
  }> {
    const written: string[] = [];
    const [options] = buildLoggerOptions({
      level: 'info',
      serviceName: 'api',
      serviceVersion: '1.0.0',
      environment: 'development',
      fileEnabled: false,
      fileDirectory: '',
      retentionDays: 1,
    }).pinoHttp as [Options, DestinationStream];
    const logRequest = pinoHttp(options, {
      write: (line: string) => written.push(line),
    });

    const server = createServer((req, res) => {
      if (idAlreadyOnTheRequest !== undefined) {
        req.id = idAlreadyOnTheRequest;
      }
      logRequest(req, res);
      req.log.info('working');
      res.end('ok');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;

    const onReply = await new Promise<string | undefined>((resolve, reject) => {
      request(
        {
          host: '127.0.0.1',
          port,
          path,
          agent: false,
          headers:
            sent === undefined
              ? otherHeaders
              : { ...otherHeaders, [HEADER]: sent },
        },
        (response) => {
          response.resume();
          response.on('end', () =>
            resolve(response.headers[HEADER] as string | undefined),
          );
        },
      )
        .on('error', reject)
        .end();
    });
    await new Promise((resolve) => server.close(resolve));

    return {
      onReply,
      written,
      lines: written.map((line) => JSON.parse(line) as Line),
    };
  }

  const lineOfTheHandler = (lines: Line[]): Line =>
    lines.find((line) => line.msg === 'working') as Line;
  const completionLine = (lines: Line[]): Line =>
    lines.find((line) => String(line.msg).startsWith('HTTP GET ')) as Line;

  it("returns the caller's id and puts it on every line the request writes", async () => {
    const { onReply, lines } = await serve('Order-42');

    expect(onReply).toBe('Order-42');
    expect(lineOfTheHandler(lines)[LOG_FIELD]).toBe('Order-42');
    expect(completionLine(lines)[LOG_FIELD]).toBe('Order-42');
  });

  it('gives a call without an id a new one, on the reply and on every line', async () => {
    const { onReply, lines } = await serve();

    expect(onReply).toMatch(NEW_ID);
    expect(lineOfTheHandler(lines)[LOG_FIELD]).toBe(onReply);
    expect(completionLine(lines)[LOG_FIELD]).toBe(onReply);
  });

  it('replaces an id that is not safe to log, on the reply and on every line', async () => {
    const { onReply, lines } = await serve('abc def');

    expect(onReply).toMatch(NEW_ID);
    expect(lineOfTheHandler(lines)[LOG_FIELD]).toBe(onReply);
    expect(completionLine(lines)[LOG_FIELD]).toBe(onReply);
  });

  it('logs under the id the request already has, as it does under Fastify', async () => {
    const { lines } = await serve(undefined, 'given-by-the-adapter');

    expect(lineOfTheHandler(lines)[LOG_FIELD]).toBe('given-by-the-adapter');
    expect(completionLine(lines)[LOG_FIELD]).toBe('given-by-the-adapter');
  });

  it('writes the id once on the completion line, beside what the request ended with', async () => {
    const { written, lines } = await serve('Order-42');
    const completion = written.find((line) =>
      line.includes('"HTTP GET '),
    ) as string;

    expect(completion.split(`"${LOG_FIELD}"`)).toHaveLength(2);
    expect(completionLine(lines)).toMatchObject({
      StatusCode: 200,
      RequestMethod: 'GET',
      RequestPath: '/v1/hello',
      Environment: 'development',
    });
  });

  // Kubernetes calls the health addresses once a minute and the health test
  // writes its own line, so a call to them writes no request line.
  it.each([
    '/health/startup',
    '/health/live',
    '/health/ready',
    '/health/ready?probe=1',
  ])('writes no request line for a call to %s', async (path) => {
    const { lines } = await serve('Order-42', undefined, path);

    expect(completionLine(lines)).toBeUndefined();
    expect(lineOfTheHandler(lines)[LOG_FIELD]).toBe('Order-42');
  });

  it('keeps the request line of an address that only starts like a health address', async () => {
    const { lines } = await serve('Order-42', undefined, '/health/readyz');

    expect(completionLine(lines)).toMatchObject({
      RequestPath: '/health/readyz',
    });
  });

  // The caller's token rides in Authorization, a session in Cookie, and a query
  // string may carry either, so none of them may reach a log line.
  it('writes no token, cookie or query string when a call sends all three', async () => {
    const { written } = await serve(
      'Order-42',
      undefined,
      '/v1/hello?access_token=query-secret',
      {
        authorization: 'Bearer token-secret',
        cookie: 'session=cookie-secret',
      },
    );

    expect(written.length).toBeGreaterThanOrEqual(2);

    for (const line of written) {
      expect(line).not.toContain('token-secret');
      expect(line).not.toContain('cookie-secret');
      expect(line).not.toContain('query-secret');
      expect(line).not.toContain('"headers"');
    }
  });

  it('logs the request as its method and path and the reply as its status when the request ends', async () => {
    const { lines } = await serve('Order-42');

    expect(lineOfTheHandler(lines).req).toEqual({
      method: 'GET',
      url: '/v1/hello',
    });
    expect(completionLine(lines).req).toEqual({
      method: 'GET',
      url: '/v1/hello',
    });
    expect(completionLine(lines).res).toEqual({ statusCode: 200 });
  });

  it('binds nothing but the id before the request has ended', async () => {
    const { lines } = await serve('Order-42');

    expect(lineOfTheHandler(lines)).not.toHaveProperty('StatusCode');
    expect(lineOfTheHandler(lines)).not.toHaveProperty('RequestPath');
  });
});
