import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { shutdownAzureMonitor } from '@azure/monitor-opentelemetry';

/**
 * Sends the records the Azure Monitor library still holds when the app stops,
 * then shuts the library down. The library sends its records in batches a few
 * seconds apart, so without this a pod that stops loses the records of its last
 * calls (its request records, outgoing call records and log lines). Nest runs
 * this hook when the app closes, once the server takes no more calls: on the
 * stop signal Kubernetes sends (SIGTERM), through app.enableShutdownHooks() in
 * main.ts. The library documents its shutdown as the way to send what it holds
 * before the process exits. With telemetry off the library has nothing set up,
 * and its shutdown does nothing. Counterpart: telemetry/instrument.ts, which
 * sets the library up.
 */
@Injectable()
export class TelemetryShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await shutdownAzureMonitor();
  }
}
