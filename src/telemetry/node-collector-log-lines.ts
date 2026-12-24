/**
 * Sends the app's log lines to the shard's node collector, beside its traces
 * (node-collector.ts), when the shard names one. On AWS the collector for
 * customer apps writes them to the app's own log store, where the Logs page
 * reads them (plan step 1534). They are the lines Application Insights gets on
 * Azure: the same lowest level, text and names, through the same bridge from
 * pino, and each line written in a request carries the request's trace id and
 * span id. The collector's copy also names the request (request-operation.ts).
 *
 * The console and the log files stay as they are. What OpenTelemetry says about
 * its own work, such as a call the collector did not take, goes to its own
 * diagnostics and never to the app's logger: it would make a line, which would
 * fail to be sent, which would make a line.
 *
 * Counterparts: telemetry/instrument.ts, which sets this up as the app starts,
 * and telemetry/telemetry-shutdown.ts, which sends the lines still held as the
 * app stops.
 */
import type { Context } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import { defaultResource } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type ReadableLogRecord,
  type SdkLogRecord,
} from '@opentelemetry/sdk-logs';
import type { NodeCollectorTracing } from './node-collector';
import {
  prepareLogLine,
  MOST_RECORDS_IN_ONE_CALL,
  SendWithinLimitsExporter,
} from './node-collector-exporter';
import { keepRequestOperation } from './request-operation';

/**
 * Sends each line to the collector in batches and in the background, so nothing
 * that writes a line waits for the collector. When the collector does not
 * answer, lines are dropped once 2,048 are waiting.
 */
export class SendLogLinesToNodeCollectorProcessor extends BatchLogRecordProcessor {
  private readonly exporter: SendWithinLimitsExporter<ReadableLogRecord>;

  constructor(endpoint: string) {
    const exporter = new SendWithinLimitsExporter<ReadableLogRecord>(
      new OTLPLogExporter({ url: endpoint }),
      prepareLogLine,
    );
    super({ exporter, maxExportBatchSize: MOST_RECORDS_IN_ONE_CALL });
    this.exporter = exporter;
  }

  override onEmit(line: SdkLogRecord, writtenIn?: Context): void {
    if (writtenIn) {
      keepRequestOperation(line, writtenIn);
    }
    super.onEmit(line);
  }

  override shutdown(): Promise<void> {
    this.exporter.startStopping();
    return super.shutdown();
  }
}

/** The log pipeline started for an app with no Application Insights, while it runs. */
let started: LoggerProvider | undefined;

/**
 * Starts sending log lines for an app with no Application Insights, so the
 * collector is the one place they go besides the console and the log files. It
 * has to run before nestjs-pino loads pino: the bridge takes hold of pino as it
 * loads, and hands its lines to the log pipeline registered by then. The bridge
 * writes no trace id into pino's own lines here, so the console and the log
 * files keep the lines they had.
 */
export function startLogLinesToNodeCollector({
  endpoint,
  resource,
}: NodeCollectorTracing): void {
  started = new LoggerProvider({
    resource: defaultResource().merge(resource),
    processors: [new SendLogLinesToNodeCollectorProcessor(endpoint)],
  });
  logs.setGlobalLoggerProvider(started);
  registerInstrumentations({
    instrumentations: [
      new PinoInstrumentation({ disableLogCorrelation: true }),
    ],
  });
}

/**
 * Sends the lines the pipeline started above still holds and shuts it down.
 * Nothing when it was never started: beside Application Insights, the monitor
 * library's shutdown sends the collector's lines too.
 */
export async function shutdownNodeCollectorLogLines(): Promise<void> {
  const loggerProvider = started;
  started = undefined;
  await loggerProvider?.shutdown();
}
