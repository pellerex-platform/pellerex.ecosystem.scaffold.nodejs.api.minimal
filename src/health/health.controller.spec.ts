import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AddressInfo, createServer } from 'net';
import {
  DatabaseCheckAnswer,
  DatabaseCheckService,
} from './database-check.service';
import { HEALTH_CHECKS } from './health-check';
import { HealthController } from './health.controller';
import { HealthTester } from './health-tester';

describe('HealthController', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    jest.restoreAllMocks();
  });

  /** Starts the health addresses on Fastify with these stand-ins for what they answer from. */
  async function serve(providers: unknown[]): Promise<void> {
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: providers as never[],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }

  /** What each address answered, as "<status> <content type> <body>". */
  async function answersOf(paths: string[]): Promise<Record<string, string>> {
    const answered: Record<string, string> = {};
    for (const path of paths) {
      const response = await app!.inject({
        method: 'GET',
        url: path,
        headers: { accept: 'application/json' },
      });
      answered[path] =
        `${response.statusCode} ${String(response.headers['content-type'])} ${response.body}`;
    }
    return answered;
  }

  /**
   * Serves the three health addresses on Fastify, from a tester that reports the
   * given state, and returns what each answered as "<status> <content type> <body>".
   */
  async function answers(state: {
    started: boolean;
    healthy: boolean;
  }): Promise<Record<string, string>> {
    await serve([
      {
        provide: HealthTester,
        useValue: {
          started: () => state.started,
          healthy: () => state.healthy,
        },
      },
      { provide: DatabaseCheckService, useValue: {} },
    ]);
    return answersOf(['/health/startup', '/health/live', '/health/ready']);
  }

  /** What the database check address answers when the check says this. */
  async function databaseAnswer(
    database: DatabaseCheckAnswer,
  ): Promise<string> {
    await serve([
      { provide: HealthTester, useValue: {} },
      {
        provide: DatabaseCheckService,
        useValue: { answer: () => Promise.resolve(database) },
      },
    ]);
    return (await answersOf(['/health/database']))['/health/database'];
  }

  it('answers Unhealthy at every address before the first test', async () => {
    expect(await answers({ started: false, healthy: false })).toEqual({
      '/health/startup': '503 text/plain; charset=utf-8 Unhealthy',
      '/health/live': '503 text/plain; charset=utf-8 Unhealthy',
      '/health/ready': '503 text/plain; charset=utf-8 Unhealthy',
    });
  });

  it('answers Healthy at every address after a passed test', async () => {
    expect(await answers({ started: true, healthy: true })).toEqual({
      '/health/startup': '200 text/plain; charset=utf-8 Healthy',
      '/health/live': '200 text/plain; charset=utf-8 Healthy',
      '/health/ready': '200 text/plain; charset=utf-8 Healthy',
    });
  });

  // A failed test keeps the app started, so Kubernetes does not kill it while it
  // starts, and the answer is one word with no reason: anyone can call it.
  it('answers Unhealthy at live and ready after a failed test, with no reason', async () => {
    expect(await answers({ started: true, healthy: false })).toEqual({
      '/health/startup': '200 text/plain; charset=utf-8 Healthy',
      '/health/live': '503 text/plain; charset=utf-8 Unhealthy',
      '/health/ready': '503 text/plain; charset=utf-8 Unhealthy',
    });
  });

  it.each([
    ['reached', '200 application/json; charset=utf-8 {"database":"reached"}'],
    [
      'not-reached',
      '503 application/json; charset=utf-8 {"database":"not-reached"}',
    ],
    ['none', '200 application/json; charset=utf-8 {"database":"none"}'],
  ] as const)(
    'answers the database check %s with its status and that word alone',
    async (database, answered) => {
      expect(await databaseAnswer(database)).toBe(answered);
    },
  );

  // The app as it runs, with nothing in its health test, signing in to a
  // database where every connection is refused.
  it('answers startup, live and ready as before while the database is down', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const closed = createServer();
    await new Promise<void>((resolve) =>
      closed.listen(0, '127.0.0.1', resolve),
    );
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const connectionString = `Server=127.0.0.1,${port};Database=tezt-orders;User Id=tezt_user;Password=tezt-password;`;

    await serve([
      HealthTester,
      { provide: HEALTH_CHECKS, useValue: [] },
      DatabaseCheckService,
      {
        provide: ConfigService,
        useValue: {
          get: (key: string) =>
            key === 'dbConnectionString' ? connectionString : undefined,
        },
      },
    ]);
    await app!.get(HealthTester).test();

    expect(
      await answersOf([
        '/health/startup',
        '/health/live',
        '/health/ready',
        '/health/database',
      ]),
    ).toEqual({
      '/health/startup': '200 text/plain; charset=utf-8 Healthy',
      '/health/live': '200 text/plain; charset=utf-8 Healthy',
      '/health/ready': '200 text/plain; charset=utf-8 Healthy',
      '/health/database':
        '503 application/json; charset=utf-8 {"database":"not-reached"}',
    });
  });
});
