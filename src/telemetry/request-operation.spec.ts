import { context } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Controller, Get, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import diagnosticsChannel from 'diagnostics_channel';
import {
  keepRequestOperation,
  nameEachRequest,
  readRequestOperation,
} from './request-operation';

/** The name kept for a record made at this point of the app's work. */
function readNameOfARecordMadeHere(): string | undefined {
  const record = {};
  keepRequestOperation(record, context.active());
  return readRequestOperation(record);
}

@Controller()
class RoutesOfEveryKind {
  @Get([
    '/',
    'v1/orders/:id',
    'v1/orders/:orderId/lines/:lineId',
    'v1/days/:from-:to',
    'v1/files/*',
  ])
  name(): string {
    return readNameOfARecordMadeHere() ?? 'no name';
  }
}

/**
 * The one form a request is named in, the same in all five API templates: the
 * method, a space, and the route with each parameter between braces. How the
 * records of a running app carry it is in node-collector-log-lines.spec.ts.
 */
describe('the name of a request', () => {
  const tracerProvider = new NodeTracerProvider();
  const subscribed = jest.spyOn(diagnosticsChannel, 'subscribe');
  let app: NestFastifyApplication;

  beforeAll(async () => {
    // The context every record finds its request in, as the running app has it.
    tracerProvider.register();
    nameEachRequest();

    @Module({ controllers: [RoutesOfEveryKind] })
    class AppUnderTest {}
    const moduleRef = await Test.createTestingModule({
      imports: [AppUnderTest],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    // Routes with what only Fastify's own way of writing them has.
    const answer = () => readNameOfARecordMadeHere() ?? 'no name';
    const fastify = app.getHttpAdapter().getInstance();
    fastify.get('/v1/numbers/:number(^\\d+$)', answer);
    fastify.get('/v1/perhaps/:id?', answer);
    fastify.get('/v1/orders::search', answer);
    await app.init();
    await fastify.ready();
  });

  afterAll(async () => {
    await app.close();
    await tracerProvider.shutdown();
    context.disable();
    // Jest runs other files' tests in this process, whose apps name no request.
    for (const [channel, listener] of subscribed.mock.calls) {
      diagnosticsChannel.unsubscribe(channel, listener);
    }
    jest.restoreAllMocks();
  });

  it.each([
    ['/', 'GET /'],
    ['/v1/orders/42', 'GET /v1/orders/{id}'],
    ['/v1/orders/42?page=2', 'GET /v1/orders/{id}'],
    ['/v1/orders/42/lines/7', 'GET /v1/orders/{orderId}/lines/{lineId}'],
    ['/v1/days/1-31', 'GET /v1/days/{from}-{to}'],
    ['/v1/files/2026/receipt.pdf', 'GET /v1/files/{path}'],
    ['/v1/numbers/42', 'GET /v1/numbers/{number}'],
    ['/v1/perhaps/42', 'GET /v1/perhaps/{id}'],
    ['/v1/orders:search', 'GET /v1/orders:search'],
  ])('of a call to %s is %s', async (url, name) => {
    const answer = await app.inject({ method: 'GET', url });

    expect(answer.body).toBe(name);
  });

  it('is not kept for a record made outside a request', () => {
    expect(readNameOfARecordMadeHere()).toBeUndefined();
  });
});
