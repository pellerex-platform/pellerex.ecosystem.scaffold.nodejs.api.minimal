import type { NestFastifyApplication } from '@nestjs/platform-fastify';

/**
 * What every reply of the app carries, set once for the whole app before it
 * starts (main.ts calls this). It is kept out of main.ts because main.ts starts
 * the server as soon as it loads and holds the port token until an app is
 * made, so a test could not load it.
 *
 * - "Cache-Control: no-store" on every reply: health replies, a 404 for an
 *   unknown address, error replies and the answer to a browser origin check
 *   included, so no browser and no cache on the way keeps anything the app
 *   answers. It replaces any Cache-Control a route sets, so an app that wants
 *   a reply kept changes this hook.
 * - Browser access only for the websites in the settings list
 *   (`cors.allowedOrigins` in `config.{env}.json`). While the list is empty no
 *   CORS handling is added at all, so the app sends no origin headers. A listed
 *   website may use any method and any header, but never credentials: Pellerex
 *   tokens travel in the Authorization header, never in cookies.
 */
export function applyNoStoreAndWebsiteList(
  app: NestFastifyApplication,
  allowedOrigins: string[],
): void {
  // onSend runs for every reply Fastify sends, the answer to a browser origin
  // check too, which ends the request before any onRequest hook added here runs.
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onSend', (_req, reply, payload, done) => {
      void reply.header('Cache-Control', 'no-store');
      done(null, payload);
    });

  if (allowedOrigins.length > 0) {
    app.enableCors({
      origin: allowedOrigins,
      credentials: false,
      // Any method. Any header: with no header list set, the reply names back
      // the headers the browser asks for, Authorization included, which a "*"
      // would not cover.
      methods: '*',
    });
  }
}
