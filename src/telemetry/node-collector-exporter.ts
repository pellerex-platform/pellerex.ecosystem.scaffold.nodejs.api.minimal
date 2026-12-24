/**
 * The one way out to the shard's node collector, for spans and log lines alike
 * (node-collector.ts, node-collector-log-lines.ts): what the collector gets of
 * each record, and how much goes in one call.
 *
 * The collector takes at most 4 MB in one call and refuses a larger one whole,
 * with every record in it (measured on 25 Dec 2026: 512 lines of 7 KB were all
 * kept, 512 lines of 9 KB were all lost). 512 is what the libraries put in one
 * call by themselves, so a burst of errors with long stacks would be lost just
 * when it matters. The limits below are the same in all five API templates (plan
 * step 1534).
 */
import type { Attributes } from '@opentelemetry/api';
import type { AnyValue } from '@opentelemetry/api-logs';
import { type ExportResult, ExportResultCode } from '@opentelemetry/core';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-node';
import { readRequestOperation } from './request-operation';

/** The most records in one call. */
export const MOST_RECORDS_IN_ONE_CALL = 50;

/** The longest a line's text, or the stack of an exception, is sent, in bytes. */
const LONGEST_TEXT_BYTES = 32_768;

/** The longest any other one value is sent, in bytes. */
const LONGEST_VALUE_BYTES = 4_096;

/** What a value that was cut ends in, inside its limit. */
const CUT_MARK = '[cut]';

/** OpenTelemetry's name for the stack of an exception, on a line and on a span's event. */
const EXCEPTION_STACK_ATTRIBUTE = 'exception.stacktrace';

/** The name the Logs page reads a record's request by, the same in all five API templates. */
const REQUEST_OPERATION_ATTRIBUTE = 'RequestOperation';

/**
 * How long the app may take, as it stops, to send what it still holds: as long
 * as one call to a collector that does not answer waits unless it is set
 * otherwise (OTEL_EXPORTER_OTLP_TIMEOUT). It is well inside the 120 seconds the
 * chart gives a pod to leave.
 */
const TIME_TO_STOP_MS = 10_000;

/** What an exporter of the OpenTelemetry library does, for spans and for log lines. */
interface Exporter<Item> {
  export(batch: Item[], done: (result: ExportResult) => void): void;
  shutdown(): Promise<void>;
}

/** The text within its limit as sent (UTF-8), cut between two characters when it is longer. */
function cutText(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) {
    return text;
  }
  // The encoder writes whole characters only, and says how much of the text fitted.
  const room = new Uint8Array(limit - CUT_MARK.length);
  const { read } = new TextEncoder().encodeInto(text, room);
  return text.slice(0, read) + CUT_MARK;
}

/**
 * The value within its limit. A list or an object is kept as it is while it
 * fits, and sent as its JSON text, cut, when it does not.
 */
function cutValue(value: AnyValue, limit: number): AnyValue {
  if (typeof value === 'string') {
    return cutText(value, limit);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) <= limit ? value : cutText(text, limit);
}

/** Every attribute within its limit: an exception's stack within the longer one. */
function cutAttributes<Kind extends Attributes | Record<string, AnyValue>>(
  attributes: Kind,
): Kind {
  return Object.fromEntries(
    Object.entries(attributes).map(([name, value]) => [
      name,
      cutValue(
        value as AnyValue,
        name === EXCEPTION_STACK_ATTRIBUTE
          ? LONGEST_TEXT_BYTES
          : LONGEST_VALUE_BYTES,
      ),
    ]),
  ) as Kind;
}

/** Makes the attributes a record is sent with: its own, cut, and the request it was made in. */
function prepareAttributes<Kind extends Attributes | Record<string, AnyValue>>(
  record: { attributes: Kind } & object,
): Kind {
  const operation = readRequestOperation(record);
  return cutAttributes(
    operation === undefined
      ? record.attributes
      : { ...record.attributes, [REQUEST_OPERATION_ATTRIBUTE]: operation },
  );
}

/**
 * Gives the record with some of its parts replaced. The record itself stays as it
 * is, since Application Insights may be sent the same one.
 */
function replaceParts<Item extends object>(
  item: Item,
  parts: Partial<Item>,
): Item {
  return Object.create(item, Object.getOwnPropertyDescriptors(parts)) as Item;
}

/** Makes a log line as the collector gets it. */
export function prepareLogLine(line: ReadableLogRecord): ReadableLogRecord {
  return replaceParts(line, {
    body: cutValue(line.body, LONGEST_TEXT_BYTES),
    attributes: prepareAttributes(line),
  });
}

/** Makes a span as the collector gets it, the exceptions it holds as events included. */
export function prepareSpan(span: ReadableSpan): ReadableSpan {
  const { message } = span.status;
  return replaceParts(span, {
    name: cutText(span.name, LONGEST_VALUE_BYTES),
    status: {
      ...span.status,
      ...(message && { message: cutText(message, LONGEST_VALUE_BYTES) }),
    },
    attributes: prepareAttributes(span),
    events: span.events.map((event) => ({
      ...event,
      attributes: event.attributes && cutAttributes(event.attributes),
    })),
    links: span.links.map((link) => ({
      ...link,
      attributes: link.attributes && cutAttributes(link.attributes),
    })),
  });
}

/**
 * Sends batches to the collector one call after another, each record as
 * `prepare` makes it, through the library's own gRPC exporter. It runs in the
 * background: a request never waits for it.
 *
 * As the app stops, everything still held goes out within TIME_TO_STOP_MS: a
 * collector that does not answer would otherwise hold the app for the length of
 * a call for every batch. A batch it does not take then fails the shutdown, so
 * the app says why its last records are missing.
 */
export class SendWithinLimitsExporter<Item> implements Exporter<Item> {
  /** Settles once every batch handed over so far was sent, or was not taken. */
  private everyBatchDone: Promise<void> = Promise.resolve();

  /** Ends the wait for the call under way, as a call that was not taken. */
  private giveUpCall?: () => void;

  private stopping = false;
  private timeIsUp = false;

  /** Why the first batch that was not taken as the app stops was not. */
  private failureAsItStops?: Error;

  constructor(
    private readonly exporter: Exporter<Item>,
    private readonly prepare: (item: Item) => Item,
  ) {}

  export(batch: Item[], done: (result: ExportResult) => void): void {
    this.everyBatchDone = this.everyBatchDone
      .then(() => this.sendBatch(batch))
      .catch((error: Error) => ({ code: ExportResultCode.FAILED, error }))
      .then((result: ExportResult) => {
        if (this.stopping) {
          this.failureAsItStops ??= result.error;
        }
        done(result);
      });
  }

  forceFlush(): Promise<void> {
    return this.everyBatchDone;
  }

  /** Gives the batches still to come, as the app stops, TIME_TO_STOP_MS in all. */
  startStopping(): void {
    this.stopping = true;
    setTimeout(() => {
      this.timeIsUp = true;
      this.giveUpCall?.();
    }, TIME_TO_STOP_MS).unref();
  }

  async shutdown(): Promise<void> {
    const closed = this.exporter.shutdown();
    // The library waits for a call that was given up on as well.
    if (!this.timeIsUp) {
      await closed;
    }
    if (this.failureAsItStops) {
      throw this.failureAsItStops;
    }
  }

  private sendBatch(batch: Item[]): Promise<ExportResult> {
    return new Promise((resolve, reject) => {
      this.giveUpCall = () =>
        reject(
          new Error(
            `The node collector did not take the last records within ${TIME_TO_STOP_MS / 1000} seconds of the app stopping`,
          ),
        );
      if (this.timeIsUp) {
        this.giveUpCall();
        return;
      }
      this.exporter.export(batch.map(this.prepare), resolve);
    });
  }
}
