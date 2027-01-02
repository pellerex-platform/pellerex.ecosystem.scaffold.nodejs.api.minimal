# NestJS Managed-API Scaffold (Pellerex)

A production-ready **NestJS** backend-API scaffold for the Pellerex managed-API
platform — the Node.js peer of `dotnet.api.scaffold.minimal`. It satisfies the same
platform contract (tokeniser, port <port-number>, root health paths, Helm topology, CSI Key
Vault, DockerHub, ProxyApi) so the generic provisioning chain runs against it with no
special-casing.

Tokens such as `RepoUniqueNormalisedIdentifier`, `RepoUniqueIdentifier`,
`<*-namespace>`, `<*-keyvault-name>`, `<azure-app-insights-connection-string-in-{env}>`
and `<secret-provider-class-enabled>` are substituted by the platform
`TemplateTokeniser` at `InstallRepoTemplate`.

## Key decisions baked in

| Area | Choice | Decision |
|---|---|---|
| HTTP adapter | **Fastify** (`@nestjs/platform-fastify`), held at 11.2.11 in `package-lock.json`: 11.2.12 brings `path-to-regexp` 9, which ships only as an ES module, and Jest 30 cannot load it, so the unit tests fail. Move it once the tests can load ES modules | NODE-D20 |
| Package overrides | `overrides` in `package.json` take packages to fixed releases that the packages bringing them in do not ask for yet: the OpenTelemetry SDK, logs and HTTP tracing to the 0.223 line (`@azure/monitor-opentelemetry` 1.21.0 asks for 0.221, and the HTTP tracing fix is 0.222.0), `glob` to 14 under Jest and the Nest CLI, and `minimatch` to 11 for the copies from 7.0.0 to 11.0.7. The four OpenTelemetry entries move together, and with them every OpenTelemetry package in `dependencies`, each at its release built on the same line (the instrumentation, its pino, HTTP, fetch and SQL Server parts, the logs API and SDK and the gRPC trace and log exporters on 0.223, the core, tracer and resources on 2.12, the API on 1.9). Take an entry out once the package that brings it in asks for the fixed release itself | NODE-D21 |
| Port | The `<port-number>` token everywhere, provisioned platform-wide | NODE-D5 |
| Health | `/health/{startup,live,ready}` (root, no `/api`), answering `Healthy` (200) or `Unhealthy` (503) from the health test `HealthTester` runs once a minute; one log line per test, and no request line and no Application Insights request record for these addresses. A new app has nothing to test: provide its checks as `HEALTH_CHECKS` in `health.module.ts`. The chart's Kubernetes checks take a pod out of traffic after two failed checks and restart it after five. Beside them, `/health/database` answers whether the app reaches its database, for Pellerex's move job only (plan step 1420): it signs in with the `DbConnectionString` secret and sends `SELECT 1` within 5 seconds, answering `{"database": "reached"}` (200), `{"database": "not-reached"}` (503) or, with no connection string, `{"database": "none"}` (200); why it failed goes to one warning line of codes only. It is not part of startup, live or ready, no Kubernetes check calls it, and its calls keep their request line and record | NODE-D12 |
| Config | `@nestjs/config` + `config.{env}.json`, validate-at-boot / fail-fast | NODE-D22 |
| Secrets | CSI **tmpfs file mount**, key-per-file → `@nestjs/config` (no `secretObjects`, no env vars, never in etcd) | NODE-D6 |
| Telemetry | `@azure/monitor-opentelemetry` (first-party) from the connection-string token. Every trace is kept (`tracesPerSecond: 0`: the library's default keeps at most 5 a second), and the library's own call for its settings is not recorded as one of the app's outgoing calls. An outgoing call record keeps its address up to the question mark, without the query text, as in the .NET and Java templates (the call itself still goes out with its query). Every record names the app by its own name, the repository's normalised name, which `instrument.ts` sets as `OTEL_SERVICE_NAME` before the library is set up. When the chart's `nodeCollectorEndpoint` names the shard's node collector (on AWS `http://customer-apps-collector.monitoring:4317`), the app also sends its traces and log lines there over OTLP gRPC, or there alone when it has no connection string (`telemetry/node-collector.ts`, `telemetry/node-collector-log-lines.ts`): the span of each request and of each call it makes with the http module, with fetch and to its SQL Server database, and every log line Application Insights would get, named by the app and its environment (`service.name`, `deployment.environment`), every trace kept, with no query string and no database query text, and never figures. Every record made in a request carries `RequestOperation`, the method and the route such as `GET /v1/orders/{id}`, never the address as it was called; a call that matches no route carries its method alone (`telemetry/request-operation.ts`). One call holds at most 50 records, a line's text and an exception's stack are cut at 32,768 bytes and any other value at 4,096, because the collector refuses a call of over 4 MB whole (`telemetry/node-collector-exporter.ts`). The value is empty in every values file, so the chart leaves `OTEL_EXPORTER_OTLP_ENDPOINT` out of the pod and the app sends no OTLP | NODE-D7 |
| Logging | **pino** (`nestjs-pino`) fan-out: JSON console + daily-rolling files + App Insights, or the shard's node collector, via the OTel pino bridge; config-driven level; correlation id | NODE-D7 |
| Shutdown | A pod that leaves waits 15 seconds before the app is told to stop (the chart's `preStop` sleep), so the calls it holds finish first, and has 120 seconds in all (`terminationGracePeriodSeconds`), as the platform charts; `app.enableShutdownHooks()` (SIGTERM drain); as the app closes, `TelemetryShutdown` shuts the monitor library down, which sends the records it still holds, so a stopping pod keeps the records of its last calls; it sends the spans and log lines held for the node collector the same way, within 10 seconds, and a store or collector that does not take them in time fails the shutdown, which Nest logs before the process ends | NODE-D13 |
| Node | pinned `node:22-alpine`, multi-stage, non-root (uid 1001), `npm ci --omit=dev` runtime | NODE-D15 / D21 |
| Hardening | Helm `securityContext`: read-only root FS, drop ALL caps, no-priv-esc, seccomp `RuntimeDefault`; no service account token in the pod (`automountServiceAccountToken: false`: the app never calls the Kubernetes API); `npm audit` CI gate | NODE-D21 |
| Safety | global `ValidationPipe` + class-validator DTOs, global exception filter (no stack traces in prod), Helmet, TS `strict` | NODE-D22 |

## Environment model

- `NODE_ENV` — Node runtime mode. **`production` in every deployed environment** (NODE-D14).
- `APP_ENV` — selects `config.{env}.json` (`development` | `staging` | `qualityassurance` | `production`). Kept separate from `NODE_ENV`.
- `ContainerMode=true` — enables reading secrets from the CSI mount (`SECRETS_MOUNT_PATH`, default `/mnt/secrets-store`).

**Local development.** `config.development.json` supplies non-secret config. Secret material lives in a local key-per-file directory — **`~/.pellerex/secrets/<product>/`** — that mirrors the prod CSI `/mnt/secrets-store` layout exactly (one file per secret). `./start/setup-secrets.sh` seeds it and `./start/run-local.sh` points the app at it via `SECRETS_MOUNT_PATH` (running in container mode so the read path matches prod). Same convention as every non-.NET Pellerex scaffold.

## Logging (Serilog parity)

Structured logging via **pino** (`nestjs-pino`), fanned out to three sinks like the .NET scaffold's Serilog:

1. **Console** — JSON to stdout (always; collected by the platform).
2. **Files** — daily-rolling `log-<date>.log` (text) + `log-<date>.json` (JSON) under
   `logging.file_directory`, pruned after `retention_days`. In-cluster the directory is a writable
   `emptyDir` (`/var/log/app`) mounted by the Helm chart (read-only root FS stays intact).
3. **Azure Application Insights** — `@opentelemetry/instrumentation-pino` bridges every record into
   the OTel logs pipeline that `useAzureMonitor` registers (first-party, in-process — no collector),
   with trace↔log correlation injected automatically. On a shard that names its node collector, as
   on AWS, the same bridge sends every record there, with the same names (`telemetry/node-collector-log-lines.ts`);
   the console and the files keep the lines they have.

Every record carries `service.name` / `service.version` / `deployment.environment`. Every request has
a correlation id: an inbound `X-Correlation-Id` is taken as sent when it is at most 128 characters of
ASCII letters, digits, hyphens, underscores and dots, and any other, or none, is replaced with a new
UUID. The id is always echoed on the response, and every record written while the request is served
carries it as `CorrelationId`. Settings precedence: env var > `config.{env}.json` > default: `LOG_LEVEL`,
`LOG_FILE_ENABLED`, `LOG_FILE_DIRECTORY`, `LOG_RETENTION_DAYS` map to the `logging` block.

No log holds a request header (the caller's token travels in `Authorization`), a cookie or a query
string: a record names the request by its method and its path without the query, and the reply by its
status code only. The exception filter logs and answers with the path without the query too.

## Replies

- **No caching.** Every reply carries `Cache-Control: no-store`: health replies, a 404 for an unknown
  address, error replies and the answer to a browser origin check included (`src/common/no-store-and-website-list.ts`).
- **Websites that may call the app from a browser.** `cors.allowedOrigins` in each `config.{env}.json`
  lists them, one list per environment. It is empty in production, staging and QA, and while it is
  empty the app adds no CORS handling at all, so it sends no origin headers.
  `config.development.json` lists the local React dev server (`http://localhost:5173`). To let a
  website call the app, add it to the file of each environment it needs, written as a browser names it
  (`https://www.example.com`: http or https, the host and an optional port, no path, no trailing slash),
  and merge the change: the next build ships the files in the image, and `APP_ENV` picks each
  environment's file. A listed website may use any method and any header, but never credentials
  (Pellerex tokens travel in the `Authorization` header, never in cookies). A website written any other
  way stops the app at boot with a message naming the setting.

## Layout

```
src/
  main.ts                     Fastify bootstrap, no-store and the website list, Helmet, ValidationPipe, exception filter, shutdown hooks
  app.module.ts               ConfigModule (validate-at-boot) + LoggerModule (pino) + Health + Hello
  config/                     config.{env}.json loader + CSI key-per-file secret reader + Joi schema
  logging/                    pino sink fan-out: rotating file streams + logger options
  telemetry/instrument.ts     Azure Monitor OpenTelemetry init + pino→OTel logs bridge (imported first)
  telemetry/node-collector.ts traces to the shard's node collector over OTLP gRPC, when the chart names one
  telemetry/node-collector-log-lines.ts   log lines to the same collector
  telemetry/node-collector-exporter.ts    what the collector gets of each record, within the limits of one call
  telemetry/request-operation.ts          the name of the request each record was made in (RequestOperation)
  common/                     no-store on every reply and the website list + global exception filter
  health/                     health test (once a minute) + controller for /health/{startup,live,ready} + the database check, /health/database
  hello/                      sample endpoint + class-validator DTO + /v1/secret-status
acceptance-tests/             black-box tests of the running app, with packages and Jest settings of their own; no part of the app or its image
docker/
  install-on-the-build-machines-chip.js   the production packages of either half, installed on the build machine's own chip, so no Node.js runs under emulation
  install-production-packages.sh          the same on the image's own chip, for an app with a package that must run a script there: a time limit and up to three tries (the ARM half's emulator can hang it)
infrastructure/
  Dockerfile is at repo root
  Helm/                       Deployment + Service(ClusterIP 80→<port-number>) + serviceaccount, per-env values; no public address: the app is reached only through the Pellerex gateway, inside the cluster
  secret-provider-class-{env}.yaml   CSI file mount, *-api-vault, no secretObjects
  aws/secret-provider-class-{env}.yaml   the same secrets, in files with the same names, for an app that runs on AWS
  azure-containers-pipelines.yml     npm ci → nest build → unit tests (Dockerfile stage) → npm audit → docker build/push
```

## Develop

```bash
./start/setup-secrets.sh   # once: seed ~/.pellerex/secrets/<product>/ (key-per-file)
./start/run-local.sh       # http://localhost:<port-number> — reads secrets from the local mount (prod parity)

# or plain, without the local secret mount:
npm ci
npm run start:dev          # http://localhost:<port-number>
npm test
npm run build              # -> dist/
```

Health: `GET /health/startup|live|ready`, and the database check `GET /health/database`. Sample: `GET /v1/hello`, `POST /v1/echo`
`{ "message": "..." }`, `GET /v1/secret-status` (proves the Key Vault secret was
read from the tmpfs mount without exposing its value).

Both builds (`.github/workflows/ci.yaml` and the Azure DevOps pipeline) run `npm test` in the
Dockerfile's `unit-tests` stage and keep the JUnit results and Cobertura coverage as the
`test-coverage` artifact, which Pellerex reads after the build for the app's Test Coverage tab.
A failing test stops the build before the image is built.

## Acceptance Tests

`acceptance-tests/` holds the app's acceptance tests: black-box tests that call the running app over HTTP, as any client does, and never load its code. They have packages, a lock file and Jest settings of their own, so nothing they use reaches the app or its image, and `npm test` at the root still runs the unit tests in `src/` alone.

- **The machinery is one package.** `@pellerex/testing`, Pellerex's testing library for Node, holds in its acceptance part the client the tests call the app with, set-up and tear-down, the program that runs the tests, the checks every run makes, and the adapter that writes the result file. `acceptance-tests/package.json` pins its version, so moving to a new version changes that one number and, with `npm install` in `acceptance-tests/`, the lock file. A test file takes it with `import { makeClient } from '@pellerex/testing/acceptance';`. The package's code and its own tests live in the `pellerex.ecosystem.sdk.testing.nodejs` repository.
- **Its `overrides`** take `glob` and `minimatch` to the fixed releases the app's own take them to (Package overrides, above). Take an entry out here when it goes there.
- **Every test has a type**, and the folder its file is in is the type: `release/`, `acceptance/`, or `shared/` for a test of both. Release tests are the only ones that ever run against a deployed copy, so they must be safe on live: light, and touching only data they create. Acceptance tests run only against a local copy. A test file anywhere else in `acceptance-tests/`, or one whose name does not end in `.spec.ts`, makes the run an error.
- **Every test has a name of its own.** The result file keeps a test by its name alone, so two tests with one name, even in different files, make the run an error.
- **Run a set** against a running copy of the app, with Node 22 or later installed:
  ```bash
  acceptance-tests/run.sh --type Acceptance --target http://localhost:<port-number> --out result.json
  ```
  It ends with 0 when every test passed, 1 when a test failed, and 2 when the run itself broke. The result file holds every test with every request it sent and every response it got, with secrets taken out. It installs the tests' packages first, into a folder of the run's own that goes when it ends, since the adapter comes in the package; when they cannot be installed, the run ends with 2 and npm's errors, and no result file.
- **Call the app** with `makeClient()`, using paths without a leading slash, such as `v1/hello`. When the run has a credential, a folder of files named in `ACCEPTANCE_TESTS_CREDENTIALS`, the client sends it.
- **Set-up and tear-down.** Name each record a test creates with `nameRecord('kind')`, create it through the app's API, and register how to remove it with `removeAfterTest(name, (client) => client.delete(...))`. Tear-down removes it after the test, even when the test fails. A record it could not remove fails the test, and the run's result names it, so it can be found by the run's id and removed by hand.
- **Examples:** one Release test (`release/correlation-id.spec.ts`), one Acceptance test (`acceptance/health-routes.spec.ts`), and one of both (`shared/sample-route.spec.ts`).
- **`standup.yaml`** tells the stand-up tool how to start this app in a container for a local run.
