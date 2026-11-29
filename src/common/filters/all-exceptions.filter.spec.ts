import { BadRequestException, Controller, Get, Logger } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter } from './all-exceptions.filter';

/** Routes that fail on the server and refuse the call, so the filter answers. */
@Controller('v1')
class FailingController {
  @Get('fails')
  fails(): never {
    throw new Error('the work failed');
  }

  @Get('refuses')
  refuses(): never {
    throw new BadRequestException('the call was refused');
  }
}

describe('AllExceptionsFilter', () => {
  let app: NestFastifyApplication;
  let logError: jest.SpyInstance;

  beforeEach(async () => {
    logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const moduleRef = await Test.createTestingModule({
      controllers: [FailingController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
    logError.mockRestore();
  });

  it.each([
    ['/v1/fails', 500],
    ['/v1/refuses', 400],
  ])(
    'replies with the path and no query string when %s fails',
    async (path, status) => {
      const response = await app.inject({
        method: 'GET',
        url: `${path}?access_token=query-secret`,
      });

      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({ statusCode: status, path });
      expect(response.body).not.toContain('query-secret');
    },
  );

  it('logs the path and no query string when a route fails on the server', async () => {
    await app.inject({
      method: 'GET',
      url: '/v1/fails?access_token=query-secret',
    });

    expect(logError).toHaveBeenCalledWith(
      '/v1/fails -> 500',
      expect.any(String),
    );
    expect(JSON.stringify(logError.mock.calls)).not.toContain('query-secret');
  });
});
