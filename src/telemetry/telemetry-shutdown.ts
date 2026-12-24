import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { shutdownAzureMonitor } from '@azure/monitor-opentelemetry';
import { shutdownNodeCollectorTracing } from './node-collector';
import { shutdownNodeCollectorLogLines } from './node-collector-log-lines';

/**
 * Sends the records the Azure Monitor library still holds when the app stops,
 * then shuts the library down, and does the same for the spans and log lines
 * held for the shard's node collector when the app sends there alone. All of
 * them send in batches a few seconds apart, so without this a pod that stops
 * loses the records of its last calls (its request records, outgoing call
 * records and log lines). Nest runs this hook when the app closes, once the
 * server takes no more calls: on the stop signal Kubernetes sends (SIGTERM),
 * through app.enableShutdownHooks() in main.ts. The library documents its
 * shutdown as the way to send what it holds before the process exits. Whatever
 * was not set up has nothing to shut down, and its shutdown does nothing. A
 * store or collector that does not take the last records in time (each send
 * waits up to 10 seconds) fails the shutdown: Nest logs why and the process
 * ends. Every shutdown is waited for before a failure is passed on, since the
 * others are still sending until then. Counterparts: telemetry/instrument.ts,
 * which sets the library up, telemetry/node-collector.ts and
 * telemetry/node-collector-log-lines.ts.
 */
@Injectable()
export class TelemetryShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    const shutdowns = await Promise.allSettled([
      shutdownAzureMonitor(),
      shutdownNodeCollectorTracing(),
      shutdownNodeCollectorLogLines(),
    ]);
    const failed = shutdowns.find(
      (shutdown): shutdown is PromiseRejectedResult =>
        shutdown.status === 'rejected',
    );
    if (failed) {
      throw failed.reason;
    }
  }
}
