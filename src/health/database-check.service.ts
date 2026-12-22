import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConnectionPool, config as DriverSettings } from 'mssql';

/**
 * What the database check answers, the same three words in all five API
 * templates (plan step 1420): `reached` when the database answered the read in
 * time, `not-reached` when it did not, and `none` when the app has no
 * connection string, so no database.
 */
export type DatabaseCheckAnswer = 'reached' | 'not-reached' | 'none';

/**
 * How long one check may take, sign-in and read together (plan step 1420). A
 * check that has not finished by then has not reached the database.
 */
export const DATABASE_CHECK_TIME_LIMIT_MS = 5_000;

/** The one query a check sends: it reads none of the app's data and saves nothing. */
const DATABASE_CHECK_QUERY = 'SELECT 1';

/** What the time limit gives when it ends a check, told apart from any failure the driver gives. */
const TIME_UP = Symbol('the database check time limit');

/**
 * The most errors `describeFailure` reads beneath a failure. The driver nests
 * three or four; the limit only stops an error whose causes point back at it.
 */
const MOST_ERRORS_READ = 10;

/**
 * Answers whether this copy of the app reaches its database, at
 * `GET /health/database` (`HealthController`). Pellerex's move job asks it on
 * the app's other cloud before it moves the app's compute there (MC-D51).
 * Refusing every other caller is the front door's job (ProxyApi), so the app
 * checks no caller and answers nothing but the word. Each call signs in to the
 * database the connection string names, on a connection of its own that it
 * closes after, sends `SELECT 1` and gives up after 5 seconds.
 *
 * It is separate from the health test (`HealthTester`), which startup, live and
 * ready answer from, and the health test never runs it: a database that is down
 * never restarts the app or takes it out of traffic.
 *
 * Why a call did not reach the database goes to one warning in the app's log,
 * made of codes only (`describeFailure`), never the connection string, a name or
 * a password.
 */
@Injectable()
export class DatabaseCheckService {
  private readonly logger = new Logger(DatabaseCheckService.name);

  /**
   * The driver's settings for the app's database, read once from the connection
   * string as the app starts: undefined when the app has none, or why the check
   * cannot use the one it has.
   */
  private readonly settings: DriverSettings | string | undefined;

  constructor(config: ConfigService) {
    const connectionString = config.get<string>('dbConnectionString') ?? '';
    this.settings =
      connectionString === ''
        ? undefined
        : readDriverSettings(connectionString);
  }

  /** Reads the database within the time limit, and logs why when it was not reached. */
  async answer(): Promise<DatabaseCheckAnswer> {
    if (this.settings === undefined) {
      return 'none';
    }

    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise<typeof TIME_UP>((resolve) => {
      timer = setTimeout(() => resolve(TIME_UP), DATABASE_CHECK_TIME_LIMIT_MS);
    });

    const failure = await Promise.race([
      this.readDatabase(this.settings),
      timeUp,
    ]);
    clearTimeout(timer);

    if (failure === undefined) {
      return 'reached';
    }

    // The .NET template's words, which the other templates write too.
    this.logger.warn(
      failure === TIME_UP
        ? `Database check: the database did not answer within ${DATABASE_CHECK_TIME_LIMIT_MS / 1000} seconds`
        : `Database check: the database was not reached (${failure})`,
    );
    return 'not-reached';
  }

  /**
   * Signs in to the database, sends the query and closes the connection. It
   * resolves with why the database was not reached, or undefined when it
   * answered, and never rejects: the database is outside the app, so its
   * failure is the check's answer, not an error of the app. After the time
   * limit it carries on until the driver's own limits end it, then closes.
   */
  private async readDatabase(
    settings: DriverSettings | string,
  ): Promise<string | undefined> {
    if (typeof settings === 'string') {
      return settings;
    }

    // The server's own numbers for a refused sign-in (18456 a wrong password,
    // 40615 a firewall that refuses this address, 4060 a missing database): the
    // driver's error for a refused sign-in keeps only the server's message.
    const sqlErrorNumbers: number[] = [];
    const connection = new ConnectionPool({
      ...settings,
      beforeConnect: (driverConnection) => {
        driverConnection.on('errorMessage', (message) =>
          sqlErrorNumbers.push(message.number),
        );
      },
    });

    try {
      await connection.connect();
      await connection.request().query(DATABASE_CHECK_QUERY);
      return undefined;
    } catch (error) {
      return describeFailure(error, sqlErrorNumbers);
    } finally {
      // A connection that never opened has nothing to close, and the check's
      // answer is already known, so a failure to close changes nothing.
      await connection.close().catch(() => undefined);
    }
  }
}

/**
 * The driver's settings for the database a connection string names, or why the
 * check cannot use the string. The string is in the form Pellerex writes into
 * the app's vault (`Server=tcp:host,1433;Initial Catalog=...;User ID=...`) or
 * the local one `start/setup-secrets.sh` writes (`Database=...;User Id=...`);
 * the driver reads both, keeps encryption and the server's certificate check
 * on unless the string turns them off, and keeps a password holding `=` whole.
 * The check's own limits replace the string's `Connection Timeout`, and its
 * one connection is never shared.
 */
function readDriverSettings(connectionString: string): DriverSettings | string {
  let settings: DriverSettings;
  try {
    settings = ConnectionPool.parseConnectionString(connectionString);
  } catch {
    // The driver's message can quote a value of the string, so only the fact is kept.
    return 'the connection string could not be read';
  }

  // Each one is needed: without a database the sign-in would reach the user's
  // default one, which says nothing about the app's, and without a user or a
  // password it could only be refused, at the cost of a sign-in to the shared
  // pool.
  if (
    !settings.server ||
    !settings.database ||
    !settings.user ||
    !settings.password
  ) {
    return 'the connection string lacks its server, database, user or password';
  }

  return {
    ...settings,
    connectionTimeout: DATABASE_CHECK_TIME_LIMIT_MS,
    requestTimeout: DATABASE_CHECK_TIME_LIMIT_MS,
    pool: { min: 0, max: 1 },
  };
}

/**
 * Why the database was not reached, in codes alone: the driver's error codes
 * (`ELOGIN`, `ESOCKET`, `ETIMEOUT`), the system's beneath them
 * (`ECONNREFUSED`, found in the error's causes and in the list of errors Node
 * gathers when it tries each of a server's addresses) and the server's numbers
 * ("SQL error 18456"). The messages are left out: they can name the server, the
 * user or the database, or quote a value of the connection string.
 */
function describeFailure(error: unknown, sqlErrorNumbers: number[]): string {
  const codes: string[] = [];
  const failures: unknown[] = [error];
  for (
    let looked = 0;
    looked < MOST_ERRORS_READ && failures.length > 0;
    looked += 1
  ) {
    const failure = failures.shift();
    // Any object is read, not only an `instanceof Error`, so the codes are
    // found whichever realm made the error (Node makes its own network errors).
    if (typeof failure !== 'object' || failure === null) {
      continue;
    }

    const { code, originalError, cause, errors } = failure as {
      code?: unknown;
      originalError?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (typeof code === 'string' && !codes.includes(code)) {
      codes.push(code);
    }
    failures.push(
      originalError,
      cause,
      ...(Array.isArray(errors) ? errors : []),
    );
  }

  const parts = [
    ...codes,
    ...[...new Set(sqlErrorNumbers)].map((number) => `SQL error ${number}`),
  ];
  return parts.length > 0 ? parts.join(', ') : 'a failure with no code';
}
