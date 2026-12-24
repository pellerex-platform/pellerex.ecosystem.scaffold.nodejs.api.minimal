/**
 * What the node collector's tests share: a stand-in collector on this machine, a
 * way to run an app that sends to it, and the settings and time limits they go
 * by. Not a test itself, and never part of an app: the build leaves out every
 * file whose name ends in spec.ts (tsconfig.build.json).
 */
import { execFile } from 'child_process';
import type { Server } from 'http';
import type { AddressInfo, Server as TcpServer } from 'net';
import { join } from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protobuf from 'protobufjs';

/**
 * The part of OpenTelemetry's protocol (opentelemetry-proto: trace.proto,
 * logs.proto, common.proto, resource.proto, trace_service.proto and
 * logs_service.proto) the stand-in collector reads: each span's ids, kind,
 * attributes and events, each log line's level, text, attributes and ids, and
 * the attributes of the app that sent them. Every other field is skipped as it
 * is read. A text is declared as the bytes it is sent as, because this reader
 * would take a text that is not valid UTF-8 without a word (readText).
 */
const PROTOCOL = protobuf.parse(
  `syntax = "proto3";
    package opentelemetry.proto;
    message AnyValue {
      oneof value {
        bytes string_value = 1; bool bool_value = 2; int64 int_value = 3; double double_value = 4;
        ArrayValue array_value = 5; KeyValueList kvlist_value = 6;
      }
    }
    message ArrayValue { repeated AnyValue values = 1; }
    message KeyValueList { repeated KeyValue values = 1; }
    message KeyValue { bytes key = 1; AnyValue value = 2; }
    message Resource { repeated KeyValue attributes = 1; }
    message Event { bytes name = 2; repeated KeyValue attributes = 3; }
    message Span {
      bytes trace_id = 1; bytes span_id = 2; bytes parent_span_id = 4;
      bytes name = 5; int32 kind = 6; repeated KeyValue attributes = 9; repeated Event events = 11;
    }
    message ScopeSpans { repeated Span spans = 2; }
    message ResourceSpans { Resource resource = 1; repeated ScopeSpans scope_spans = 2; }
    message ExportTraceServiceRequest { repeated ResourceSpans resource_spans = 1; }
    message LogRecord {
      bytes severity_text = 3; AnyValue body = 5; repeated KeyValue attributes = 6;
      bytes trace_id = 9; bytes span_id = 10;
    }
    message ScopeLogs { repeated LogRecord log_records = 2; }
    message ResourceLogs { Resource resource = 1; repeated ScopeLogs scope_logs = 2; }
    message ExportLogsServiceRequest { repeated ResourceLogs resource_logs = 1; }`,
).root;

/** The address a collector takes traces at over gRPC (trace_service.proto). */
const TRACE_EXPORT_PATH =
  '/opentelemetry.proto.collector.trace.v1.TraceService/Export';

/** The address a collector takes log lines at over gRPC (logs_service.proto). */
const LOGS_EXPORT_PATH =
  '/opentelemetry.proto.collector.logs.v1.LogsService/Export';

/** The most a collector takes in one call: it refuses a larger one whole. */
export const MOST_BYTES_IN_ONE_CALL = 4 * 1024 * 1024;

/** The trace protocol's numbers for the span of a request answered, and of a call made. */
export const SERVER_SPAN = 2;
export const CLIENT_SPAN = 3;

/** A span as the stand-in collector got it. */
export interface SpanSent {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
  /** What the app that sent it says about itself. */
  app: Record<string, unknown>;
}

/** A log line as the stand-in collector got it. */
export interface LineSent {
  level: string;
  text: unknown;
  traceId?: string;
  spanId?: string;
  attributes: Record<string, unknown>;
  /** What the app that sent it says about itself. */
  app: Record<string, unknown>;
}

/** One call the stand-in collector took: how large it was, and the records it held. */
interface CallTaken {
  bytes: number;
  records: Array<SpanSent | LineSent>;
}

interface AnyValue {
  arrayValue?: { values?: AnyValue[] };
  kvlistValue?: { values?: KeyValue[] };
  stringValue?: Buffer;
  intValue?: number;
  boolValue?: boolean;
  doubleValue?: number;
}

interface KeyValue {
  key: Buffer;
  value?: AnyValue;
}

const STRICT_UTF_8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A text as it was sent. It throws when the text is not valid UTF-8. */
const readText = (text?: Buffer): string => STRICT_UTF_8.decode(text);

/** An id as it was sent, written as text, or undefined when none was. */
const readId = (id?: Buffer): string | undefined => id?.toString('base64');

function valueOf(value: AnyValue = {}): unknown {
  if (value.arrayValue) {
    return (value.arrayValue.values ?? []).map(valueOf);
  }
  return value.kvlistValue
    ? valuesOf(value.kvlistValue.values)
    : value.stringValue
      ? readText(value.stringValue)
      : (value.intValue ?? value.boolValue ?? value.doubleValue);
}

const valuesOf = (attributes: KeyValue[] = []): Record<string, unknown> =>
  Object.fromEntries(
    attributes.map(({ key, value }) => [readText(key), valueOf(value)]),
  );

/** One call's bytes, read as this message of the protocol. */
function read<Message>(message: string, call: Buffer): Message {
  const type = PROTOCOL.lookupType(`opentelemetry.proto.${message}`);
  return type.toObject(type.decode(call), { longs: Number }) as Message;
}

/** The spans in one call the app made. */
function spansIn(call: Buffer): SpanSent[] {
  const { resourceSpans = [] } = read<{
    resourceSpans?: Array<{
      resource?: { attributes?: KeyValue[] };
      scopeSpans?: Array<{
        spans?: Array<{
          traceId: Buffer;
          spanId: Buffer;
          parentSpanId?: Buffer;
          name?: Buffer;
          kind?: number;
          attributes?: KeyValue[];
          events?: Array<{ name?: Buffer; attributes?: KeyValue[] }>;
        }>;
      }>;
    }>;
  }>('ExportTraceServiceRequest', call);
  return resourceSpans.flatMap(({ resource, scopeSpans = [] }) =>
    scopeSpans.flatMap(({ spans = [] }) =>
      spans.map((span) => ({
        traceId: span.traceId.toString('base64'),
        spanId: span.spanId.toString('base64'),
        parentSpanId: readId(span.parentSpanId),
        name: readText(span.name),
        kind: span.kind ?? 0,
        attributes: valuesOf(span.attributes),
        events: (span.events ?? []).map((event) => ({
          name: readText(event.name),
          attributes: valuesOf(event.attributes),
        })),
        app: valuesOf(resource?.attributes),
      })),
    ),
  );
}

/** The log lines in one call the app made. */
function linesIn(call: Buffer): LineSent[] {
  const { resourceLogs = [] } = read<{
    resourceLogs?: Array<{
      resource?: { attributes?: KeyValue[] };
      scopeLogs?: Array<{
        logRecords?: Array<{
          severityText?: Buffer;
          body?: AnyValue;
          attributes?: KeyValue[];
          traceId?: Buffer;
          spanId?: Buffer;
        }>;
      }>;
    }>;
  }>('ExportLogsServiceRequest', call);
  return resourceLogs.flatMap(({ resource, scopeLogs = [] }) =>
    scopeLogs.flatMap(({ logRecords = [] }) =>
      logRecords.map((line) => ({
        level: readText(line.severityText),
        text: valueOf(line.body),
        traceId: readId(line.traceId),
        spanId: readId(line.spanId),
        attributes: valuesOf(line.attributes),
        app: valuesOf(resource?.attributes),
      })),
    ),
  );
}

/** A service of the collector that takes a call, hands its bytes over and answers that all was taken. */
const takesCallsAt = (path: string) => ({
  Export: {
    path,
    requestStream: false as const,
    responseStream: false as const,
    requestSerialize: (call: Buffer) => call,
    requestDeserialize: (call: Buffer) => call,
    // An answer with nothing in it: everything was taken.
    responseSerialize: () => Buffer.alloc(0),
    responseDeserialize: (answer: Buffer) => answer,
  },
});

export interface StandInCollector {
  server: grpc.Server;
  port: number;
  spans: SpanSent[];
  lines: LineSent[];
  calls: CallTaken[];
  /** Why each call it refused for what it held was refused. */
  refusals: string[];
}

/**
 * A collector that takes traces and log lines over gRPC on a free port of this
 * machine, as the node collector takes them, and keeps everything it gets. It
 * refuses a call larger than the real one takes, and one with a text that is not
 * valid UTF-8, with every record in it.
 */
export async function startStandInCollector(): Promise<StandInCollector> {
  const spans: SpanSent[] = [];
  const lines: LineSent[] = [];
  const calls: CallTaken[] = [];
  const refusals: string[] = [];
  const server = new grpc.Server({
    'grpc.max_receive_message_length': MOST_BYTES_IN_ONE_CALL,
  });
  const keep =
    <Sent extends SpanSent | LineSent>(
      readSent: (call: Buffer) => Sent[],
      kept: Sent[],
    ) =>
    (
      call: grpc.ServerUnaryCall<Buffer, Buffer>,
      answer: grpc.sendUnaryData<Buffer>,
    ) => {
      let sent: Sent[];
      try {
        sent = readSent(call.request);
      } catch (error) {
        refusals.push(String(error));
        answer({ code: grpc.status.INVALID_ARGUMENT, details: String(error) });
        return;
      }
      kept.push(...sent);
      calls.push({ bytes: call.request.length, records: sent });
      answer(null, Buffer.alloc(0));
    };
  server.addService(takesCallsAt(TRACE_EXPORT_PATH), {
    Export: keep(spansIn, spans),
  });
  server.addService(takesCallsAt(LOGS_EXPORT_PATH), {
    Export: keep(linesIn, lines),
  });
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (error, boundPort) => (error ? reject(error) : resolve(boundPort)),
    ),
  );
  return { server, port, spans, lines, calls, refusals };
}

/** Starts a server on a free port of this machine and gives its port. */
export async function listenOnAFreePort(
  server: Server | TcpServer,
): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** What one run of the app under test wrote as its last line. */
export interface AppRun {
  answers: Array<{ path: string; status: number; milliseconds: number }>;
  closeMilliseconds: number;
  /** Why the app's close failed, or null when it did not. */
  closeFailure: string | null;
  /** Every line the app wrote to the console before that. */
  consoleLines: string[];
}

/** The template's own folder, where the app under test runs from. */
const TEMPLATE_FOLDER = join(__dirname, '..', '..');

/** The app the tests run. */
const APP_UNDER_TEST = join(__dirname, 'node-collector-app.for-spec.ts');

/**
 * The connection string of an app made without Application Insights, in the form
 * EngineeringOps writes it. The set-up reads the environment before the app's
 * settings file, so the tests hold whatever that file says.
 */
export const NO_CONNECTION_STRING = '<no-connection-string-placeholder>';

/** How long one send waits for a collector that does not answer (OpenTelemetry's own limit). */
const LONGEST_SEND_MS = 10_000;

/**
 * The longest a request may take while the app's sends wait for the collector. A
 * request that waited for a send would take about as long as the send does, so
 * half of that tells the two apart, with room for a busy machine.
 */
export const LONGEST_ANSWER_MS = LONGEST_SEND_MS / 2;

/**
 * The longest the app may take to stop: the 10 seconds it gives its last sends,
 * with room for a busy machine. The chart gives a pod 120 seconds to leave.
 */
export const LONGEST_STOP_MS = 30_000;

/**
 * What the app says as it stops when the collector never answered: the call under
 * way ran out of time, or the time the app gives its last sends did. The two come
 * together when a call starts just before the app stops.
 */
export const LAST_RECORDS_NOT_SENT =
  /DEADLINE_EXCEEDED|did not take the last records within 10 seconds/;

/**
 * Runs the app under test with these settings, on a shard with no Application
 * Insights, as on AWS.
 */
export function runTheApp(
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
      ['--require', 'ts-node/register/transpile-only', APP_UNDER_TEST],
      {
        cwd: TEMPLATE_FOLDER,
        env: environment,
        timeout: 90_000,
        maxBuffer: 256 * 1024 * 1024,
      },
      (error, output, errors) => {
        if (error) {
          reject(new Error(`${error.message}\n${errors}`));
          return;
        }
        const consoleLines = output.trim().split('\n');
        const run = JSON.parse(consoleLines.pop() ?? '') as AppRun;
        resolve({ ...run, consoleLines });
      },
    ),
  );
}
