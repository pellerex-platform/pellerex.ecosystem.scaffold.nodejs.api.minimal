/**
 * The app the node collector's tests run, as main.ts starts an app made from the
 * template: the telemetry set-up first, then a Nest app on Fastify with the
 * template's own logger, which runs TelemetryShutdown as it closes. It runs in a
 * Node process of its own, with Node's own module loading (runTheApp in
 * node-collector.for-spec.ts): Jest loads every module itself and hands the
 * instrumentations its own stand-in for Node's module system, so inside Jest
 * they never see the http module or pino load. main.ts itself holds the port
 * token until the platform fills it, so the template's own tests cannot load it.
 *
 * It asks itself for each path in PATHS_TO_ASK over a plain connection, which no
 * instrumentation records, so every span is the app's own. Then it closes, and
 * writes each answer's status and time, the time it took to close and why the
 * close failed, if it did, as its last line, and leaves, as Nest ends an app that
 * was told to stop.
 */
import './instrument';

import { Controller, Get, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { trace } from '@opentelemetry/api';
import { get } from 'http';
import { LoggerModule, Logger as PinoLogger } from 'nestjs-pino';
import { type AddressInfo, connect } from 'net';
import { Connection, Request } from 'tedious';
import {
  buildLoggerOptions,
  CORRELATION_ID_HEADER,
  takeOrMakeCorrelationId,
} from '../logging/logger-options';
import { TelemetryShutdown } from './telemetry-shutdown';

const calledService = process.env.CALLED_SERVICE_ADDRESS ?? '';

/** How many records a burst holds: what the libraries would put in one call by themselves. */
const BURST = 512;

/** An error whose stack is longer than what is sent of one. */
function makeErrorWithALongStack(): Error {
  const error = new Error('the burst');
  error.stack = `Error: the burst\n${'    at a very deep call\n'.repeat(1_800)}`;
  return error;
}

/** A text with half of a character pair in it, which no valid text holds. */
const BROKEN_TEXT = 'an order with a broken \ud800 character';

/** Makes one call to the app's database. It never signs in, so the driver refuses it at once. */
const callTheDatabase = (): Promise<void> =>
  new Promise((resolve) =>
    new Connection({ server: '127.0.0.1' }).execSql(
      new Request('SELECT 1', () => resolve()),
    ),
  );

@Controller()
class Routes {
  private readonly logger = new Logger('Routes');

  /** One call with fetch and one with the http module, each with a query, to CALLED_SERVICE_ADDRESS. */
  @Get('v1/calls-out')
  async callsOut(): Promise<string> {
    await fetch(`${calledService}/orders?page=2&token=Value`);
    await new Promise((resolve, reject) =>
      get(`${calledService}/receipts?sig=Value`, (answer) =>
        answer.resume().on('end', resolve),
      ).on('error', reject),
    );
    return 'called';
  }

  @Get('v1/hello')
  hello(): string {
    return 'hello';
  }

  /** A line at each side of the lowest level, and every kind of call out. */
  @Get('v1/orders/:id')
  async order(): Promise<string> {
    this.logger.debug('a line below the lowest level');
    this.logger.log('an order was read');
    await this.callsOut();
    await callTheDatabase();
    return 'order';
  }

  @Get('v1/caught')
  caught(): string {
    try {
      throw new TypeError('the order has no lines');
    } catch (error) {
      this.logger.error(error);
    }
    return 'caught';
  }

  /** A broken text as a line's text, as one of its values and on the request's span, with a line at each side. */
  @Get('v1/broken-text')
  brokenText(): string {
    this.logger.log('the line before');
    this.logger.log({ note: BROKEN_TEXT }, BROKEN_TEXT);
    this.logger.log('the line after');
    trace.getActiveSpan()?.setAttribute('note', BROKEN_TEXT);
    return 'written';
  }

  @Get('v1/burst-of-errors')
  burstOfErrors(): string {
    for (let index = 0; index < BURST; index += 1) {
      this.logger.error(makeErrorWithALongStack());
    }
    return 'logged';
  }

  @Get('v1/burst-of-spans')
  burstOfSpans(): string {
    for (let index = 0; index < BURST; index += 1) {
      const span = trace.getTracer('tezt').startSpan('a step of the burst');
      span.recordException(makeErrorWithALongStack());
      span.end();
    }
    return 'recorded';
  }

  /** A health address that writes a line and makes a call, as an app's own check may. */
  @Get('health/live')
  async live(): Promise<string> {
    this.logger.log('the app was asked for its health');
    if (calledService) {
      await fetch(`${calledService}/health-of-a-service`);
    }
    return 'Healthy';
  }
}

@Module({
  imports: [
    LoggerModule.forRoot(
      buildLoggerOptions({
        level: 'info',
        serviceName: 'NestJS API (staging)',
        serviceVersion: '1.0.0',
        environment: 'staging',
        fileEnabled: false,
        fileDirectory: '',
        retentionDays: 1,
      }),
    ),
  ],
  controllers: [Routes],
  providers: [TelemetryShutdown],
})
class AppUnderTest {}

/** Asks the app for a path, with a correlation id a caller sends, and gives the answer's status. */
function ask(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk) => (answer += String(chunk)));
    socket.on('end', () => resolve(Number(answer.split(' ')[1])));
    socket.on('error', reject);
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Correlation-Id: tezt-correlation-id\r\nConnection: close\r\n\r\n`,
    );
  });
}

async function run(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppUnderTest,
    new FastifyAdapter({
      genReqId: (request: {
        headers: Record<string, string | string[] | undefined>;
      }) => takeOrMakeCorrelationId(request.headers[CORRELATION_ID_HEADER]),
    }),
    { bufferLogs: true },
  );
  app.useLogger(app.get(PinoLogger));
  await app.listen(0, '127.0.0.1');
  Logger.log('the app started', 'Bootstrap');

  const { port } = app.getHttpServer().address() as AddressInfo;
  const answers = [];
  for (const path of JSON.parse(process.env.PATHS_TO_ASK ?? '[]') as string[]) {
    const asked = Date.now();
    const status = await ask(port, path);
    answers.push({ path, status, milliseconds: Date.now() - asked });
  }

  const closing = Date.now();
  let closeFailure: string | null = null;
  await app
    .close()
    .catch((error: Error) => (closeFailure = error.message || String(error)));
  const lastLine = JSON.stringify({
    answers,
    closeMilliseconds: Date.now() - closing,
    closeFailure,
  });
  process.stdout.write(`${lastLine}\n`, () => process.exit(0));
}

run().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(error);
  process.exit(1);
});
