import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';

/**
 * NODE-D22 — global exception filter. Returns a structured error envelope and
 * never leaks a stack trace in production.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<{ url?: string }>();

    // The path without its query: a query string may carry a token or other
    // values the caller sent, and none of it goes into the log or the reply.
    const path = request?.url?.split('?')[0];

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const message =
      exception instanceof HttpException
        ? exception.getResponse()
        : 'Internal server error';

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `${path ?? ''} -> ${status}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    const isProduction = process.env.NODE_ENV === 'production';

    reply.status(status).send({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: path ?? null,
      message,
      ...(isProduction || !(exception instanceof Error)
        ? {}
        : { stack: exception.stack }),
    });
  }
}
