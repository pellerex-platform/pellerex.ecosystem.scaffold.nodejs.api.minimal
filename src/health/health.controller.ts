import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { FastifyReply } from 'fastify';
import {
  DatabaseCheckAnswer,
  DatabaseCheckService,
} from './database-check.service';
import { HealthTester } from './health-tester';

/**
 * NODE-D12: health endpoints served at ROOT (`/health/{startup,live,ready}`),
 * no `/api` prefix, matching the .NET contract. Through the front door (ProxyApi)
 * a call to them signs in like any call to the app and is left out of the
 * customer's count.
 *
 * Each answers one word from the last result of the `HealthTester`: `Healthy`
 * (200) or `Unhealthy` (503). Anyone can call them, so what failed and why goes
 * to the health test's log line only. The words are ASP.NET Core's own, which the
 * .NET scaffold answers with, so an app answers the same in every language. The
 * chart's Kubernetes checks call them.
 *
 * Beside them, `/health/database` answers whether the app reaches its database
 * (`DatabaseCheckService`). It is meant only for Pellerex's move job: refusing
 * other callers is the front door's job, so the app checks none. No Kubernetes
 * check calls it.
 */
@Controller('health')
export class HealthController {
  constructor(
    private readonly healthTester: HealthTester,
    private readonly databaseCheckService: DatabaseCheckService,
  ) {}

  /** Healthy once the first health test has finished, whatever it found. */
  @Get('startup')
  startup(@Res({ passthrough: true }) reply: FastifyReply): string {
    return answer(reply, this.healthTester.started());
  }

  /** Healthy when the last health test passed. */
  @Get('live')
  live(@Res({ passthrough: true }) reply: FastifyReply): string {
    return answer(reply, this.healthTester.healthy());
  }

  /** Healthy when the last health test passed. */
  @Get('ready')
  ready(@Res({ passthrough: true }) reply: FastifyReply): string {
    return answer(reply, this.healthTester.healthy());
  }

  /**
   * `{"database": "reached"}` (200), `{"database": "not-reached"}` (503) or, for
   * an app without a database, `{"database": "none"}` (200), the same in all
   * five API templates. Why the database was not reached goes to the app's log
   * only.
   */
  @Get('database')
  async database(
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ database: DatabaseCheckAnswer }> {
    const database = await this.databaseCheckService.answer();
    void reply.status(
      database === 'not-reached'
        ? HttpStatus.SERVICE_UNAVAILABLE
        : HttpStatus.OK,
    );
    return { database };
  }
}

function answer(reply: FastifyReply, healthy: boolean): string {
  void reply
    .status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
    .type('text/plain; charset=utf-8');
  return healthy ? 'Healthy' : 'Unhealthy';
}
