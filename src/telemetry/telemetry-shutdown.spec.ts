import { readFileSync } from 'fs';
import { Module } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { join } from 'path';
import { shutdownAzureMonitor } from '@azure/monitor-opentelemetry';
import { TelemetryShutdown } from './telemetry-shutdown';

// The library's shutdown is a stand-in: the tests check that the app asks for
// it as it stops, and nothing is sent.
jest.mock('@azure/monitor-opentelemetry', () => ({
  shutdownAzureMonitor: jest.fn().mockResolvedValue(undefined),
}));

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
    @Module({ providers: [TelemetryShutdown] })
    class AppUnderTest {}

    const moduleRef = await Test.createTestingModule({
      imports: [AppUnderTest],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    await app.init();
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
