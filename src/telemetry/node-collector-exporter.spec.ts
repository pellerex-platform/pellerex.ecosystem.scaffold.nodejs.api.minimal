import { type ExportResult, ExportResultCode } from '@opentelemetry/core';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  type ReadableLogRecord,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import {
  prepareLogLine,
  SendWithinLimitsExporter,
  prepareSpan,
} from './node-collector-exporter';

const LONGEST_TEXT_BYTES = 32_768;
const LONGEST_VALUE_BYTES = 4_096;
const countBytes = (value: unknown): number => Buffer.byteLength(String(value));

/** A log line as the library hands it over. */
function writeLine(
  body: string,
  attributes: Record<string, string | object>,
): ReadableLogRecord {
  const written = new InMemoryLogRecordExporter();
  new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: written })],
  })
    .getLogger('tezt')
    .emit({ body, attributes: attributes as Record<string, string> });
  return written.getFinishedLogRecords()[0];
}

/** What goes to the collector of each record. */
describe('what the collector gets of a record', () => {
  it('is the record as it was when everything is within its limit', () => {
    const attributes = {
      'exception.stacktrace': 's'.repeat(LONGEST_TEXT_BYTES),
      RequestPath: 'p'.repeat(LONGEST_VALUE_BYTES),
      req: { method: 'GET', url: '/v1/orders/42' },
    };
    const line = writeLine('t'.repeat(LONGEST_TEXT_BYTES), attributes);

    const sent = prepareLogLine(line);

    expect(sent.body).toBe(line.body);
    expect(sent.attributes).toEqual(attributes);
    expect(sent.hrTime).toEqual(line.hrTime);
  });

  it('is the text and the stack of a line cut at 32,768 bytes, and any other value at 4,096, each ending in [cut]', () => {
    const line = writeLine('t'.repeat(LONGEST_TEXT_BYTES + 1), {
      'exception.stacktrace': 's'.repeat(LONGEST_TEXT_BYTES + 1),
      'exception.message': 'm'.repeat(LONGEST_VALUE_BYTES + 1),
    });

    const { body, attributes } = prepareLogLine(line);

    expect(body).toBe(`${'t'.repeat(LONGEST_TEXT_BYTES - 5)}[cut]`);
    expect(attributes).toEqual({
      'exception.stacktrace': `${'s'.repeat(LONGEST_TEXT_BYTES - 5)}[cut]`,
      'exception.message': `${'m'.repeat(LONGEST_VALUE_BYTES - 5)}[cut]`,
    });
  });

  it.each([
    ['two bytes', 'é'],
    ['three bytes', '語'],
    ['four bytes', '🙂'],
  ])(
    'is cut by its bytes as sent, never inside a character of %s',
    (_size, character) => {
      const text = character.repeat(LONGEST_TEXT_BYTES);

      const { body } = prepareLogLine(writeLine(text, {}));

      const kept = String(body).slice(0, -'[cut]'.length);
      expect(String(body).endsWith('[cut]')).toBe(true);
      expect(text.startsWith(kept)).toBe(true);
      expect(kept.length % character.length).toBe(0);
      expect(countBytes(body)).toBeLessThanOrEqual(LONGEST_TEXT_BYTES);
      expect(countBytes(body)).toBeGreaterThan(LONGEST_TEXT_BYTES - 4);
    },
  );

  it('is a large list or object cut as its JSON text', () => {
    const order = { lines: Array.from({ length: 2_000 }, () => 'a line') };

    const { attributes } = prepareLogLine(writeLine('', { order }));

    expect(countBytes(attributes.order)).toBe(LONGEST_VALUE_BYTES);
    expect(attributes.order).toMatch(/^\{"lines":\["a line",.*\[cut\]$/);
  });

  it('leaves the record itself whole, for Application Insights', () => {
    const text = 't'.repeat(LONGEST_TEXT_BYTES + 1);
    const line = writeLine(text, { text });

    prepareLogLine(line);

    expect(line.body).toBe(text);
    expect(line.attributes).toEqual({ text });
  });

  it('is a span with its name, status, attributes, links and events cut the same way', () => {
    const long = 'x'.repeat(LONGEST_TEXT_BYTES + 1);
    const ended = new InMemorySpanExporter();
    const tracer = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(ended)],
    }).getTracer('tezt');
    const linked = tracer.startSpan('linked').spanContext();
    const span = tracer.startSpan(long, {
      attributes: { long },
      links: [{ context: linked, attributes: { long } }],
    });
    span.addEvent('exception', { 'exception.stacktrace': long, long });
    span.setStatus({ code: SpanStatusCode.ERROR, message: long });
    span.end();
    const [whole] = ended.getFinishedSpans();

    const sent = prepareSpan(whole);

    const value = `${'x'.repeat(LONGEST_VALUE_BYTES - 5)}[cut]`;
    const stack = `${'x'.repeat(LONGEST_TEXT_BYTES - 5)}[cut]`;
    expect(sent.name).toBe(value);
    expect(sent.status).toEqual({ code: SpanStatusCode.ERROR, message: value });
    expect(sent.attributes).toEqual({ long: value });
    expect(sent.links[0].attributes).toEqual({ long: value });
    expect(sent.links[0].context).toEqual(linked);
    expect(sent.events[0].attributes).toEqual({
      'exception.stacktrace': stack,
      long: value,
    });
    expect(sent.spanContext()).toEqual(whole.spanContext());
    expect(sent.duration).toEqual(whole.duration);
    expect(whole.attributes).toEqual({ long });
  });
});

/** How batches go to the collector while the app runs, and as it stops. */
describe('sending batches to the collector', () => {
  const TAKEN: ExportResult = { code: ExportResultCode.SUCCESS };
  const keepAsItIs = (span: ReadableSpan): ReadableSpan => span;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** An exporter whose calls are answered by the test. */
  function makeExporterAnsweredByTheTest() {
    const answers: Array<(result: ExportResult) => void> = [];
    return {
      answers,
      export: (_batch: ReadableSpan[], done: (result: ExportResult) => void) =>
        void answers.push(done),
      shutdown: jest.fn().mockResolvedValue(undefined),
    };
  }

  /** Lets everything that waits on an answer already given go on. */
  const settle = (): Promise<unknown> => jest.advanceTimersByTimeAsync(0);

  it('makes one call at a time', async () => {
    const library = makeExporterAnsweredByTheTest();
    const exporter = new SendWithinLimitsExporter(library, keepAsItIs);
    const done = jest.fn();

    exporter.export([], done);
    exporter.export([], done);
    await settle();
    expect(library.answers).toHaveLength(1);

    library.answers[0](TAKEN);
    await settle();
    expect(library.answers).toHaveLength(2);
    expect(done.mock.calls).toEqual([[TAKEN]]);
  });

  it('goes on with the next batch when one cannot be sent', async () => {
    const library = makeExporterAnsweredByTheTest();
    const failure = new Error('no such record');
    const exporter = new SendWithinLimitsExporter(library, () => {
      throw failure;
    });
    const done = jest.fn();

    exporter.export([{} as ReadableSpan], done);
    exporter.export([], done);
    await settle();

    expect(done.mock.calls).toEqual([
      [{ code: ExportResultCode.FAILED, error: failure }],
    ]);
    expect(library.answers).toHaveLength(1);
  });

  it('gives up on the call under way and every batch after it 10 seconds after the app began to stop', async () => {
    const library = makeExporterAnsweredByTheTest();
    const exporter = new SendWithinLimitsExporter(library, keepAsItIs);
    const done = jest.fn();
    exporter.export([], done);
    exporter.export([], done);

    exporter.startStopping();
    await jest.advanceTimersByTimeAsync(9_999);
    expect(done).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    expect(done).toHaveBeenCalledTimes(2);
    expect(library.answers).toHaveLength(1);
    await expect(exporter.shutdown()).rejects.toThrow(
      'The node collector did not take the last records within 10 seconds of the app stopping',
    );
    expect(library.shutdown).toHaveBeenCalledTimes(1);
  });

  it('stops cleanly when every batch was taken, whatever failed before the app began to stop', async () => {
    const library = makeExporterAnsweredByTheTest();
    const exporter = new SendWithinLimitsExporter(library, keepAsItIs);
    exporter.export([], jest.fn());
    await settle();
    library.answers[0]({
      code: ExportResultCode.FAILED,
      error: new Error('the collector was away'),
    });
    await settle();

    exporter.export([], jest.fn());
    exporter.startStopping();
    await settle();
    library.answers[1](TAKEN);
    await exporter.forceFlush();

    await expect(exporter.shutdown()).resolves.toBeUndefined();
  });
});
