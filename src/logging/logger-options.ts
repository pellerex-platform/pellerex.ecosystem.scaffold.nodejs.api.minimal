import { randomUUID } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { hostname } from 'os';
import * as pino from 'pino';
import type { Params } from 'nestjs-pino';
import { HEALTH_PATHS } from '../health/health-paths';
import { DailyRotatingFileStream } from './daily-rotating-file-stream';

const MACHINE_NAME = hostname();

/** Header used to propagate/echo the per-request correlation id (matches the
 * .NET LogContextEnrichment CorrelationId and the Go scaffold's middleware). */
export const CORRELATION_ID_HEADER = 'x-correlation-id';

/**
 * A caller's correlation id is taken as sent only when it matches this. The id
 * comes from outside and is written to the logs and to the reply, so only a run
 * of at most 128 ASCII letters, digits, hyphens, underscores and dots is.
 */
const ACCEPTABLE_CORRELATION_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The correlation id of a request: the one its caller sent in the
 * `X-Correlation-Id` header when that is safe to log, a new UUID otherwise.
 */
export function takeOrMakeCorrelationId(
  header: string | string[] | undefined,
): string {
  const sent = Array.isArray(header) ? header[0] : header;
  return sent !== undefined && ACCEPTABLE_CORRELATION_ID.test(sent)
    ? sent
    : randomUUID();
}

/** Subset of AppConfig the logger needs (mirrors the Go LogConfig). */
export interface LoggerSettings {
  level: string;
  serviceName: string;
  serviceVersion: string;
  environment: string;
  fileEnabled: boolean;
  fileDirectory: string;
  retentionDays: number;
}

/**
 * Builds the `nestjs-pino` options — the Serilog-equivalent sink fan-out:
 *
 * 1. Console — JSON to stdout (always; collected by the platform).
 * 2. Files — daily-rolling `log-<date>.log` (text) + `log-<date>.json` (JSON)
 *    under `fileDirectory`, pruned after `retentionDays` (Serilog File sinks).
 * 3. Azure Application Insights — every record is ALSO exported via the
 *    OpenTelemetry logs bridge (`@opentelemetry/instrumentation-pino`, wired in
 *    `telemetry/instrument.ts`), which hooks pino itself — no extra stream here.
 *    On a shard that names its node collector, as on AWS, the same bridge sends
 *    every record there (`telemetry/node-collector-log-lines.ts`).
 *
 * Every record carries the standing enrichers (`service.name`,
 * `service.version`, `deployment.environment`); every HTTP request has a
 * correlation id (its caller's when that is safe to log, a new one otherwise)
 * that is echoed on the response and carried by every record written while the
 * request is served. Every request but those to the health addresses writes one
 * request line when it ends.
 */
export function buildLoggerOptions(settings: LoggerSettings): Params {
  const streams: pino.StreamEntry[] = [
    { level: settings.level as pino.Level, stream: process.stdout },
  ];

  if (settings.fileEnabled && settings.fileDirectory) {
    // JSON file (.NET Logs/log-<date>.json) — machine-queryable.
    streams.push({
      level: settings.level as pino.Level,
      stream: new DailyRotatingFileStream(
        settings.fileDirectory,
        'log-',
        '.json',
        settings.retentionDays,
      ),
    });
    // Text file (.NET Logs/log-<date>.log) — human-readable.
    streams.push({
      level: settings.level as pino.Level,
      stream: new DailyRotatingFileStream(
        settings.fileDirectory,
        'log-',
        '.log',
        settings.retentionDays,
        formatTextLine,
      ),
    });
  }

  return {
    pinoHttp: [
      {
        level: settings.level,
        // Standing enrichers on every record (Serilog Enrich equivalent).
        base: {
          'service.name': settings.serviceName,
          'service.version': settings.serviceVersion,
          'deployment.environment': settings.environment,
        },
        // Correlation id: take the inbound header when it is safe to log or
        // generate one, and echo it on the response. pino-http only calls this
        // for a request that has no id yet: under Fastify the adapter has
        // already given it one (see main.ts), by the same rule.
        genReqId: (req: IncomingMessage, res: ServerResponse) => {
          const id = takeOrMakeCorrelationId(
            req.headers[CORRELATION_ID_HEADER],
          );
          res.setHeader('X-Correlation-Id', id);
          return id;
        },
        // Under Fastify the request reaches this through its middleware layer,
        // which has cut the address down to "/" by then and keeps it whole in
        // originalUrl.
        autoLogging: {
          ignore: (req: IncomingMessage & { originalUrl?: string }) =>
            HEALTH_PATHS.has((req.originalUrl ?? req.url ?? '').split('?')[0]),
        },
        // What a record says about the request and its reply: the method and the
        // path without its query, and the status code. pino-http's own record
        // holds every header (the caller's token in Authorization, the cookies)
        // and the query string, and rides on every line written while the request
        // is served, so it is replaced: no log may hold any of them.
        serializers: {
          req: (req: { method?: string; url?: string }) => ({
            method: req.method,
            url: (req.url ?? '').split('?')[0],
          }),
          res: (res: { statusCode?: number }) => ({
            statusCode: res.statusCode,
          }),
        },
        // The flat attribute names below are a CONTRACT with the Pellerex
        // portal's Logs tab: its KQL reads customDimensions.RequestMethod /
        // RequestPath / StatusCode / Elapsed / CorrelationId / Environment /
        // UserAgent / ClientIPAddress / ClientPort / Port / MachineName by
        // exact name (they must be TOP-LEVEL, not nested under req/res, for
        // the OTel pino bridge to export them as individual dimensions).
        // Renaming any of them blanks the matching column in the portal.
        // On AWS the Logs tab reads the same names from the app's own log store.
        customAttributeKeys: { responseTime: 'Elapsed' },
        customSuccessMessage: (
          req: IncomingMessage,
          res: ServerResponse,
          responseTime: number,
        ) =>
          `HTTP ${req.method ?? ''} ${(req.url ?? '').split('?')[0]} responded ${res.statusCode} in ${responseTime} ms`,
        customErrorMessage: (req: IncomingMessage, res: ServerResponse) =>
          `HTTP ${req.method ?? ''} ${(req.url ?? '').split('?')[0]} errored with ${res.statusCode}`,
        // pino-http evaluates customProps TWICE: at request start (child-logger
        // bindings) and again at response-finish. The correlation id is final
        // when the request starts, so it is bound then: every record written
        // while the request is served carries it, not only the completion line.
        // URL and status are not final yet, and binding them both times would
        // duplicate every key in the completion line with stale values first,
        // so the rest is only bound once the response has actually ended.
        customProps: (req: IncomingMessage, res: ServerResponse) => {
          if (!res.writableEnded) {
            return { CorrelationId: String(req.id) };
          }
          const forwarded = req.headers['x-forwarded-for'];
          const clientIp =
            (Array.isArray(forwarded) ? forwarded[0] : forwarded)
              ?.split(',')[0]
              ?.trim() ||
            req.socket?.remoteAddress ||
            '';
          return {
            StatusCode: res.statusCode,
            RequestMethod: req.method ?? '',
            RequestPath: (req.url ?? '').split('?')[0],
            Environment: settings.environment,
            UserAgent: req.headers['user-agent'] ?? '',
            ClientIPAddress: clientIp,
            ClientPort: String(req.socket?.remotePort ?? ''),
            Port: String(req.socket?.localPort ?? ''),
            MachineName: MACHINE_NAME,
          };
        },
      },
      pino.multistream(streams),
    ],
  };
}

/** pino numeric level → label (for the human-readable .log file). */
const LEVEL_LABELS: Record<number, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
};

/**
 * Turns a serialised pino JSON line into the text-file shape
 * (`<iso-time> [LEVEL] <msg> {extra}`), mirroring the .NET text sink's
 * `{Timestamp:G} {Message}` output template.
 */
export function formatTextLine(jsonLine: string): string {
  try {
    const record = JSON.parse(jsonLine) as Record<string, unknown>;
    const {
      level,
      time,
      msg,
      // standing enrichers + noise excluded from the text tail for readability
      'service.name': _svc,
      'service.version': _ver,
      'deployment.environment': _env,
      pid: _pid,
      hostname: _host,
      ...rest
    } = record;
    const ts = new Date(time as number).toISOString();
    const label = LEVEL_LABELS[level as number] ?? String(level);
    const tail = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : '';
    return `${ts} [${label}] ${String(msg ?? '')}${tail}\n`;
  } catch {
    return jsonLine;
  }
}
