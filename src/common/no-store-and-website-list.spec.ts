import { Controller, Get } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { HealthTester } from '../health/health-tester';
import { HealthModule } from '../health/health.module';
import { HelloController } from '../hello/hello.controller';
import { HelloService } from '../hello/hello.service';
import { AllExceptionsFilter } from './filters/all-exceptions.filter';
import { applyNoStoreAndWebsiteList } from './no-store-and-website-list';

/** A route that fails, so the exception filter answers. */
@Controller('v1')
class FailingController {
  @Get('fails')
  fails(): never {
    throw new Error('the work failed');
  }
}

const LISTED_WEBSITE = 'https://app.example.com';
const OTHER_WEBSITE = 'https://other.example.com';

describe('no-store on every reply and the website list', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  /**
   * Starts the template's health addresses and sample routes on Fastify, with
   * no-store, the given website list and the exception filter, as
   * main.ts sets them up, after the first health test has finished.
   */
  async function startApp(
    allowedOrigins: string[],
  ): Promise<NestFastifyApplication> {
    const moduleRef = await Test.createTestingModule({
      imports: [
        // The app's settings, as the database check reads them: no database.
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ dbConnectionString: '' })],
        }),
        HealthModule,
      ],
      controllers: [HelloController, FailingController],
      providers: [
        HelloService,
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    applyNoStoreAndWebsiteList(app, allowedOrigins);
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    await app.get(HealthTester).test();
    return app;
  }

  it.each([
    ['a health address', '/health/live', 200],
    ['a sample route', '/v1/hello', 200],
    ['an unknown address', '/no-such-address', 404],
    ['the exception filter', '/v1/fails', 500],
  ])(
    'reply carries no-store when %s answers',
    async (_answeredBy, url, status) => {
      const started = await startApp([]);

      const response = await started.inject({ method: 'GET', url });

      expect(response.statusCode).toBe(status);
      expect(response.headers['cache-control']).toBe('no-store');
    },
  );

  it('reply carries no-store when the app answers a browser origin check', async () => {
    const started = await startApp([LISTED_WEBSITE]);

    const response = await started.inject({
      method: 'OPTIONS',
      url: '/v1/hello',
      headers: {
        origin: LISTED_WEBSITE,
        'access-control-request-method': 'POST',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('sends no origin header when the website list is empty', async () => {
    const started = await startApp([]);

    const call = await started.inject({
      method: 'GET',
      url: '/v1/hello',
      headers: { origin: OTHER_WEBSITE },
    });
    const originCheck = await started.inject({
      method: 'OPTIONS',
      url: '/v1/hello',
      headers: {
        origin: OTHER_WEBSITE,
        'access-control-request-method': 'POST',
      },
    });

    expect(call.statusCode).toBe(200);
    expect(call.headers['access-control-allow-origin']).toBeUndefined();
    expect(originCheck.headers['access-control-allow-origin']).toBeUndefined();
    expect(originCheck.headers['access-control-allow-methods']).toBeUndefined();
  });

  it('allows the listed website without credentials when the list names it', async () => {
    const started = await startApp([LISTED_WEBSITE]);

    const call = await started.inject({
      method: 'GET',
      url: '/v1/hello',
      headers: { origin: LISTED_WEBSITE },
    });

    expect(call.statusCode).toBe(200);
    expect(call.headers['access-control-allow-origin']).toBe(LISTED_WEBSITE);
    expect(call.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('allows any method and the headers asked for when a listed website checks first', async () => {
    const started = await startApp([LISTED_WEBSITE]);

    const originCheck = await started.inject({
      method: 'OPTIONS',
      url: '/v1/hello',
      headers: {
        origin: LISTED_WEBSITE,
        'access-control-request-method': 'DELETE',
        'access-control-request-headers': 'authorization,content-type',
      },
    });

    expect(originCheck.headers['access-control-allow-origin']).toBe(
      LISTED_WEBSITE,
    );
    expect(originCheck.headers['access-control-allow-methods']).toBe('*');
    expect(originCheck.headers['access-control-allow-headers']).toBe(
      'authorization,content-type',
    );
    expect(
      originCheck.headers['access-control-allow-credentials'],
    ).toBeUndefined();
  });

  it('sends no origin header to another website when the list names one', async () => {
    const started = await startApp([LISTED_WEBSITE]);

    const call = await started.inject({
      method: 'GET',
      url: '/v1/hello',
      headers: { origin: OTHER_WEBSITE },
    });
    const originCheck = await started.inject({
      method: 'OPTIONS',
      url: '/v1/hello',
      headers: {
        origin: OTHER_WEBSITE,
        'access-control-request-method': 'POST',
      },
    });

    expect(call.statusCode).toBe(200);
    expect(call.headers['access-control-allow-origin']).toBeUndefined();
    expect(originCheck.headers['access-control-allow-origin']).toBeUndefined();
  });
});
