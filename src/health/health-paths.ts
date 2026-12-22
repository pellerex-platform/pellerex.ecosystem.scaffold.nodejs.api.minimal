/**
 * The health addresses (`HealthController`), listed once for everything that
 * leaves calls to them out: the request log (`logging/logger-options.ts`) and
 * the telemetry set-up (`telemetry/instrument.ts`). Kubernetes calls them once a
 * minute and the health test writes its own line, so a record of each call would
 * only repeat it. The database check, `/health/database`, is not one of them:
 * only Pellerex's move job asks it, rarely, so each call keeps its records.
 *
 * This file imports nothing: the telemetry set-up loads it before it starts
 * recording, and a library loaded from here would be loaded too early for that.
 */
export const HEALTH_PATHS = new Set([
  '/health/startup',
  '/health/live',
  '/health/ready',
]);
