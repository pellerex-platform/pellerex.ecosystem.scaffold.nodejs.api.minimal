/**
 * Names the request that each record sent to the node collector was made in:
 * the method, a space, and the route with its slash in front, such as
 * GET /v1/orders/{id}. Pellerex's Logs page finds and groups an app's records by
 * this name, which all five API templates write in this one form (plan step
 * 1534). It is never the address as it was called: that can hold an id or a
 * person's details, and makes one name for each call.
 *
 * Fastify knows the route of a request before anything else runs for it, so the
 * name is kept then for the request's own span. A span or a log line made while
 * the request is served takes the name of the span it was made under. The names
 * are kept beside the records, not on them, so only what goes to the collector
 * carries them (node-collector-exporter.ts): the console, the log files and
 * Application Insights get their records as they are.
 */
import {
  type Context,
  context,
  INVALID_SPAN_CONTEXT,
  SpanKind,
  trace,
} from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-node';
import { subscribe } from 'diagnostics_channel';
import type { FastifyInstance } from 'fastify';

/** Where Fastify says that it has made an app, before the app has any hook or route. */
const FASTIFY_APP_MADE_CHANNEL = 'fastify.initialization';

/**
 * A part of a route that changes from call to call, as Fastify writes it: a colon
 * and its name, then perhaps a pattern in brackets and a question mark (:id,
 * :id(\\d+), :id?), or a star at the end for the rest of the address. Two colons
 * are how Fastify writes one plain colon.
 */
const ROUTE_PARAMETER =
  /::|:([^/.\-(?:]+)(?:\((?:[^()]|\([^()]*\))*\))?\??|\*$/g;

/** The name given to the rest of an address, which has none of its own in Fastify. */
const REST_OF_ADDRESS_NAME = 'path';

/** OpenTelemetry's name for the method of a request, which the HTTP instrumentation writes on its span. */
const REQUEST_METHOD_ATTRIBUTE = 'http.request.method';

/** The name of the request that each span and log line was made in. */
const requestOperations = new WeakMap<object, string>();

/**
 * The name of a request: its method and its route, each part that changes written
 * as its name between braces, or its method alone when it matches no route.
 */
function describeRequest(method: string, route: string | undefined): string {
  // The website list answers a browser's check on a route of its own, "*",
  // which is no address of the app.
  if (!route?.startsWith('/')) {
    return method;
  }
  const path = route.replace(ROUTE_PARAMETER, (part, name?: string) =>
    part === '::' ? ':' : `{${name ?? REST_OF_ADDRESS_NAME}}`,
  );
  return `${method} ${path}`;
}

/**
 * Has every request of the app named as it arrives, in the first hook Fastify
 * runs, so everything done for the request afterwards finds the name. It has to
 * run before the app is made.
 *
 * A call to a health address has no span (instrument.ts), so it is served under
 * a placeholder, which is never sent and has no trace of its own: a line written
 * meanwhile finds the name there, and the Logs page tells health records from
 * the app's own by it. A call the app makes meanwhile still gets no span.
 */
export function nameEachRequest(): void {
  subscribe(FASTIFY_APP_MADE_CHANNEL, (message) => {
    const { fastify } = message as { fastify: FastifyInstance };
    fastify.addHook('onRequest', (request, _reply, next) => {
      const operation = describeRequest(
        request.method,
        request.routeOptions.url,
      );
      const requestSpan = trace.getSpan(context.active());
      if (requestSpan) {
        requestOperations.set(requestSpan, operation);
        next();
        return;
      }
      const placeholder = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
      requestOperations.set(placeholder, operation);
      context.with(trace.setSpan(context.active(), placeholder), () => next());
    });
  });
}

/**
 * Names a request that Fastify answered before its first hook, because it cannot
 * use the address (a broken character as in GET /v1/%ff, or a part that is too
 * long). It matched no route, so its span, which has ended by now, takes the
 * method alone.
 */
export function nameRequestAnsweredBeforeAnyHook(ended: ReadableSpan): void {
  const method = ended.attributes[REQUEST_METHOD_ATTRIBUTE];
  if (
    ended.kind === SpanKind.SERVER &&
    typeof method === 'string' &&
    !requestOperations.has(ended)
  ) {
    requestOperations.set(ended, method);
  }
}

/**
 * Keeps, for a span or a log line, the name of the request it is made in: the
 * name of the span it is made under. Nothing is kept outside a request, or
 * before the app knows the route.
 */
export function keepRequestOperation(record: object, madeIn: Context): void {
  const madeUnder = trace.getSpan(madeIn);
  const operation = madeUnder && requestOperations.get(madeUnder);
  if (operation !== undefined) {
    requestOperations.set(record, operation);
  }
}

/** Reads the name of the request a span or a log line was made in, if it was made in one. */
export function readRequestOperation(record: object): string | undefined {
  return requestOperations.get(record);
}
