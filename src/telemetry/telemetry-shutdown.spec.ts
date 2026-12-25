import { readFileSync } from 'fs';
import { Module } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { join } from 'path';
import { shutdownAzureMonitor } from '@azure/monitor-opentelemetry';
import { shutdownNodeCollectorTracing } from './node-collector';
import { shutdownNodeCollectorLogLines } from './node-collector-log-lines';
import { TelemetryShutdown } from './telemetry-shutdown';

// The library's shutdown is a stand-in: the tests check that the app asks for
// it as it stops, and nothing is sent. So are the node collector's.
jest.mock('@azure/monitor-opentelemetry', () => ({
  shutdownAzureMonitor: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('./node-collector', () => ({
  shutdownNodeCollectorTracing: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('./node-collector-log-lines', () => ({
  shutdownNodeCollectorLogLines: jest.fn().mockResolvedValue(undefined),
}));

/** An app that runs TelemetryShutdown, started and ready to close. */
async function startAnAppWithTelemetryShutdown(): Promise<NestFastifyApplication> {
  @Module({ providers: [TelemetryShutdown] })
  class AppUnderTest {}

  const moduleRef = await Test.createTestingModule({
    imports: [AppUnderTest],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
    { logger: false },
  );
  await app.init();
  return app;
}

const APP_MODULE = join(__dirname, '..', 'app.module.ts');

/**
 * The Azure Monitor library sends its records in batches a few seconds apart,
 * so the app shuts the library down as it stops, which sends what it still
 * holds. app.enableShutdownHooks() in main.ts turns Kubernetes' stop signal
 * into the same close of the app that these tests make.
 */
describe('the app as it stops', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await startAnAppWithTelemetryShutdown();
  });

  it('does not shut the monitor library down while the app runs', () => {
    expect(shutdownAzureMonitor).not.toHaveBeenCalled();
  });

  it('shuts the monitor library down once when the app closes, so its last records are sent', async () => {
    await app.close();

    expect(shutdownAzureMonitor).toHaveBeenCalledTimes(1);
  });

  /**
   * The app module holds the port token until the platform fills it, so the
   * template's own tests cannot load it; this reads it as text, as the chart
   * tests read the chart.
   */
  it('registers the shutdown in the app module, so the running app does it', () => {
    const providers = /providers:\s*\[([^\]]*)\]/.exec(
      readFileSync(APP_MODULE, 'utf8'),
    );

    expect(providers?.[1].split(',').map((name) => name.trim())).toContain(
      'TelemetryShutdown',
    );
  });
});

/**
 * An app that sends its traces to the shard's node collector alone holds its
 * last spans for a few seconds too, so it sends them as it stops. A collector
 * that does not take them in time fails the shutdown, as the monitor library's
 * own failure does: Nest logs why and the process ends.
 */
describe('the app as it stops, when it sends its traces to the node collector', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sends the spans it still holds for the collector when the app closes', async () => {
    const app = await startAnAppWithTelemetryShutdown();

    await app.close();

    expect(shutdownNodeCollectorTracing).toHaveBeenCalledTimes(1);
    expect(shutdownAzureMonitor).toHaveBeenCalledTimes(1);
  });

  it('says why when the collector does not take its last spans, as it does for the monitor library', async () => {
    (shutdownNodeCollectorTracing as jest.Mock).mockRejectedValueOnce(
      new Error('4 DEADLINE_EXCEEDED: Deadline exceeded after 10.001s'),
    );
    const app = await startAnAppWithTelemetryShutdown();

    await expect(app.close()).rejects.toThrow('4 DEADLINE_EXCEEDED');

    expect(shutdownAzureMonitor).toHaveBeenCalledTimes(1);
  });

  it('sends the log lines it still holds for the collector when the app closes', async () => {
    const app = await startAnAppWithTelemetryShutdown();

    await app.close();

    expect(shutdownNodeCollectorLogLines).toHaveBeenCalledTimes(1);
  });

  it('waits for the last log lines to go out before it says that the last spans did not', async () => {
    (shutdownNodeCollectorTracing as jest.Mock).mockRejectedValueOnce(
      new Error('4 DEADLINE_EXCEEDED: Deadline exceeded after 10.001s'),
    );
    let linesWentOut = false;
    (shutdownNodeCollectorLogLines as jest.Mock).mockImplementationOnce(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        linesWentOut = true;
      },
    );
    const app = await startAnAppWithTelemetryShutdown();

    await expect(app.close()).rejects.toThrow('4 DEADLINE_EXCEEDED');

    expect(linesWentOut).toBe(true);
  });
});
