import { execFile } from 'child_process';
import { createServer, type Server } from 'http';
import { type AddressInfo, createServer as createTcpServer, Socket } from 'net';
import { join } from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protobuf from 'protobufjs';

/**
 * The part of OpenTelemetry's trace protocol (opentelemetry-proto, trace.proto,
 * common.proto, resource.proto and trace_service.proto) the stand-in collector
 * reads: each span's ids, kind and attributes, and the attributes of the app that
 * sent it. Every other field is skipped as it is read.
 */
const EXPORT_TRACE_SERVICE_REQUEST = protobuf
  .parse(
    `syntax = "proto3";
    package opentelemetry.proto;
    message AnyValue {
      oneof value { string string_value = 1; bool bool_value = 2; int64 int_value = 3; double double_value = 4; }
    }
    message KeyValue { string key = 1; AnyValue value = 2; }
    message Resource { repeated KeyValue attributes = 1; }
    message Span {
      bytes trace_id = 1; bytes span_id = 2; bytes parent_span_id = 4;
      string name = 5; int32 kind = 6; repeated KeyValue attributes = 9;
    }
    message ScopeSpans { repeated Span spans = 2; }
    message ResourceSpans { Resource resource = 1; repeated ScopeSpans scope_spans = 2; }
    message ExportTraceServiceRequest { repeated ResourceSpans resource_spans = 1; }`,
  )
  .root.lookupType('opentelemetry.proto.ExportTraceServiceRequest');

/** The address a collector takes traces at over gRPC (trace_service.proto). */
const TRACE_EXPORT_PATH =
  '/opentelemetry.proto.collector.trace.v1.TraceService/Export';

/** The trace protocol's numbers for the span of a request answered, and of a call made. */
const SERVER_SPAN = 2;
const CLIENT_SPAN = 3;

/** A span as the stand-in collector got it. */
interface SpanSent {
  spanId: string;
  parentSpanId?: string;
  kind: number;
  attributes: Record<string, unknown>;
  /** What the app that sent it says about itself. */
  app: Record<string, unknown>;
}

interface KeyValue {
  key: string;
  value?: Record<string, unknown>;
}

const valuesOf = (attributes: KeyValue[] = []): Record<string, unknown> =>
  Object.fromEntries(
    attributes.map(({ key, value = {} }) => [
      key,
      value.stringValue ??
        value.intValue ??
        value.boolValue ??
        value.doubleValue,
    ]),
  );

/** The spans in one batch the app sent. */
function spansIn(batch: Buffer): SpanSent[] {
  const request = EXPORT_TRACE_SERVICE_REQUEST.toObject(
    EXPORT_TRACE_SERVICE_REQUEST.decode(batch),
    { longs: Number, bytes: String },
  ) as {
    resourceSpans?: Array<{
      resource?: { attributes?: KeyValue[] };
      scopeSpans?: Array<{
        spans?: Array<{
          spanId: string;
          parentSpanId?: string;
          kind?: number;
          attributes?: KeyValue[];
        }>;
      }>;
    }>;
  };
  return (request.resourceSpans ?? []).flatMap(({ resource, scopeSpans }) =>
    (scopeSpans ?? []).flatMap(({ spans }) =>
      (spans ?? []).map((span) => ({
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        kind: span.kind ?? 0,
        attributes: valuesOf(span.attributes),
        app: valuesOf(resource?.attributes),
      })),
    ),
  );
}

/**
 * A collector that takes traces over gRPC on a free port of this machine, as
 * the node collector takes them, and keeps every span it gets.
 */
async function startStandInCollector(): Promise<{
  server: grpc.Server;
  port: number;
  spans: SpanSent[];
}> {
  const spans: SpanSent[] = [];
  const server = new grpc.Server();
  server.addService(
    {
      Export: {
        path: TRACE_EXPORT_PATH,
        requestStream: false,
        responseStream: false,
        requestSerialize: (batch: Buffer) => batch,
        requestDeserialize: (batch: Buffer) => batch,
        // An answer with nothing in it: every span was taken.
        responseSerialize: () => Buffer.alloc(0),
        responseDeserialize: (answer: Buffer) => answer,
      },
    },
    {
      Export: (
        call: grpc.ServerUnaryCall<Buffer, Buffer>,
        answer: grpc.sendUnaryData<Buffer>,
      ) => {
        spans.push(...spansIn(call.request));
        answer(null, Buffer.alloc(0));
      },
    },
  );
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (error, boundPort) => (error ? reject(error) : resolve(boundPort)),
    ),
  );
  return { server, port, spans };
}

/** Starts a server on a free port of this machine and gives its port. */
async function listenOnAFreePort(
  server: Server | ReturnType<typeof createTcpServer>,
): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/**
 * The app the tests run, as main.ts starts an app made from the template: the
 * telemetry set-up first, then a Nest app on Fastify, which runs
 * TelemetryShutdown as it closes. It runs in a Node process of its own, with
 * Node's own module loading: Jest loads every module itself and hands the
 * instrumentations its own stand-in for Node's module system, so inside Jest
 * they never see the http module load. It asks itself for each path in
 * PATHS_TO_ASK over a plain connection, which no instrumentation records, so
 * every span is the app's own; GET /v1/calls-out makes one call with fetch and
 * one with the http module, each with a query, to CALLED_SERVICE_ADDRESS. Then it
 * closes, and writes each answer's status and time, the time it took to close
 * and why the close failed, if it did, as its last line.
 */
const APP_UNDER_TEST = `
require('./src/telemetry/instrument');
const { get } = require('http');
const { connect } = require('net');
const { Controller, Get, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { FastifyAdapter } = require('@nestjs/platform-fastify');
const { TelemetryShutdown } = require('./src/telemetry/telemetry-shutdown');

const calledService = process.env.CALLED_SERVICE_ADDRESS;
class Routes {
  async callsOut() {
    await fetch(calledService + '/orders?page=2&token=Value');
    await new Promise((resolve, reject) =>
      get(calledService + '/receipts?sig=Value', (answer) =>
        answer.resume().on('end', resolve),
      ).on('error', reject),
    );
    return 'called';
  }
  hello() {
    return 'hello';
  }
  live() {
    return 'Healthy';
  }
}
Controller()(Routes);
for (const [method, path] of [
  ['callsOut', 'v1/calls-out'],
  ['hello', 'v1/hello'],
  ['live', 'health/live'],
]) {
  Get(path)(Routes.prototype, method, Object.getOwnPropertyDescriptor(Routes.prototype, method));
}
class AppUnderTest {}
Module({ controllers: [Routes], providers: [TelemetryShutdown] })(AppUnderTest);

function ask(port, path) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk) => (answer += chunk));
    socket.on('end', () => resolve(Number(answer.split(' ')[1])));
    socket.on('error', reject);
    socket.write('GET ' + path + ' HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n');
  });
}

(async () => {
  const app = await NestFactory.create(AppUnderTest, new FastifyAdapter(), { logger: false });
  await app.listen(0, '127.0.0.1');
  const port = app.getHttpServer().address().port;
  const answers = [];
  for (const path of JSON.parse(process.env.PATHS_TO_ASK)) {
    const asked = Date.now();
    const status = await ask(port, path);
    answers.push({ path, status, milliseconds: Date.now() - asked });
  }
  const closing = Date.now();
  let closeFailure = null;
  await app.close().catch((error) => (closeFailure = error.message));
  console.log(JSON.stringify({ answers, closeMilliseconds: Date.now() - closing, closeFailure }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

/** What one run of the app under test wrote as its last line. */
interface AppRun {
  answers: Array<{ path: string; status: number; milliseconds: number }>;
  closeMilliseconds: number;
  /** Why the app's close failed, or null when it did not. */
  closeFailure: string | null;
}

/** The template's own folder, where the app under test runs from. */
const TEMPLATE_FOLDER = join(__dirname, '..', '..');

/**
 * The connection string of an app made without Application Insights, in the form
 * EngineeringOps writes it. The set-up reads the environment before the app's
 * settings file, so the tests hold whatever that file says.
 */
const NO_CONNECTION_STRING = '<no-connection-string-placeholder>';

/**
 * Runs the app under test with these settings, on a shard with no Application
 * Insights, as on AWS.
 */
function runTheApp(
  settings: Record<string, string>,
  pathsToAsk: string[],
): Promise<AppRun> {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    APP_ENV: 'staging',
    APPLICATIONINSIGHTS_CONNECTION_STRING: NO_CONNECTION_STRING,
    PATHS_TO_ASK: JSON.stringify(pathsToAsk),
    ...settings,
  };
  return new Promise((resolve, reject) =>
    execFile(
      process.execPath,
      [
        '--require',
        'ts-node/register/transpile-only',
        '--eval',
        APP_UNDER_TEST,
      ],
      { cwd: TEMPLATE_FOLDER, env: environment, timeout: 90_000 },
      (error, output, errors) => {
        if (error) {
          reject(new Error(`${error.message}\n${errors}`));
          return;
        }
        resolve(JSON.parse(output.trim().split('\n').pop() ?? '') as AppRun);
      },
    ),
  );
}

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
