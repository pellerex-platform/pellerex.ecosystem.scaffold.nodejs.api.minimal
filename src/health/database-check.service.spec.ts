import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'events';
import {
  ConnectionError,
  ConnectionPool,
  config as DriverSettings,
} from 'mssql';
import { AddressInfo, createServer, Server, Socket } from 'net';
import {
  DATABASE_CHECK_TIME_LIMIT_MS,
  DatabaseCheckService,
} from './database-check.service';

/** Made-up sign-in values. The password holds the characters Pellerex's passwords can hold, `=` among them. */
const SERVER = 'tezt-orders-sql.database.windows.net';
const DATABASE = 'tezt-orders';
const USER = 'tezt_orders_user';
const PASSWORD = 'tezt=Pass!#%^&*-_=+word';

/** A connection string in the form Pellerex writes into the app's vault. */
function vaultConnectionString(server = `tcp:${SERVER},1433`): string {
  return (
    `Server=${server};Initial Catalog=${DATABASE};Persist Security Info=False;` +
    `User ID=${USER};Password=${PASSWORD};MultipleActiveResultSets=True;` +
    'Encrypt=True;TrustServerCertificate=False;Connection Timeout=30;'
  );
}

/** A connection string in the form the template's start/setup-secrets.sh writes for a local run. */
const LOCAL_CONNECTION_STRING = `Server=localhost;Database=${DATABASE};User Id=sa;Password=${PASSWORD};TrustServerCertificate=True;`;

function databaseCheckFor(
  connectionString: string | undefined,
): DatabaseCheckService {
  const config = {
    get: (key: string) =>
      key === 'dbConnectionString' ? connectionString : undefined,
  };
  return new DatabaseCheckService(config as unknown as ConfigService);
}

/** What the driver was given and did while a stand-in database answered it. */
interface DriverCalls {
  settings: DriverSettings[];
  queries: string[];
  closed: number;
}

/**
 * Stands in for the database at the driver's own methods: each sign-in waits
 * for `signIn` (at once by default), then the read answers 1. The driver still
 * reads the connection string itself, so what it would send is what it was
 * given.
 */
function standInDatabase(
  signIn: (settings: DriverSettings) => Promise<void> = () => Promise.resolve(),
): DriverCalls {
  const calls: DriverCalls = { settings: [], queries: [], closed: 0 };
  jest.spyOn(ConnectionPool.prototype, 'connect').mockImplementation(function (
    this: ConnectionPool,
  ) {
    const settings = (this as unknown as { config: DriverSettings }).config;
    calls.settings.push(settings);
    return signIn(settings).then(() => this);
  } as never);
  jest.spyOn(ConnectionPool.prototype, 'request').mockImplementation(
    () =>
      ({
        query: (text: string) => {
          calls.queries.push(text);
          return Promise.resolve({ recordset: [{ '': 1 }] });
        },
      }) as never,
  );
  jest.spyOn(ConnectionPool.prototype, 'close').mockImplementation((() => {
    calls.closed += 1;
    return Promise.resolve();
  }) as never);
  return calls;
}

/**
 * A sign-in the server refuses the way SQL Server does: an error message with
 * its number, then the driver's ELOGIN error carrying the server's message.
 */
function refusedSignIn(sqlErrorNumber: number, message: string) {
  return (settings: DriverSettings): Promise<void> => {
    const driverConnection = new EventEmitter();
    settings.beforeConnect?.(driverConnection as never);
    driverConnection.emit('errorMessage', { number: sqlErrorNumber, message });
    return Promise.reject(new ConnectionError(message, 'ELOGIN'));
  };
}

/** An address on this machine where nothing listens, so every connection is refused. */
async function refusedAddress(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `127.0.0.1,${port}`;
}

describe('the database check', () => {
  let warnings: string[];
  let silentServer: Server | undefined;
  const silentConnections: Socket[] = [];

  beforeEach(() => {
    warnings = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((line: unknown) => {
      warnings.push(String(line));
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    silentConnections.forEach((socket) => socket.destroy());
    silentConnections.length = 0;
    await new Promise<void>((resolve) =>
      silentServer ? silentServer.close(() => resolve()) : resolve(),
    );
    silentServer = undefined;
  });

  it.each([
    ['no connection string', undefined],
    ['an empty connection string', ''],
  ])(
    'answers none, and signs in nowhere, when the app has %s',
    async (_, connectionString) => {
      const calls = standInDatabase();

      expect(await databaseCheckFor(connectionString).answer()).toBe('none');
      expect(calls.settings).toHaveLength(0);
      expect(warnings).toEqual([]);
    },
  );

  it('answers reached, and closes its connection, when the database answers the read', async () => {
    const calls = standInDatabase();

    expect(await databaseCheckFor(vaultConnectionString()).answer()).toBe(
      'reached',
    );
    expect(calls.closed).toBe(1);
    expect(warnings).toEqual([]);
  });

  it('sends SELECT 1 and nothing else, so it reads none of the app data and saves nothing', async () => {
    const calls = standInDatabase();

    await databaseCheckFor(vaultConnectionString()).answer();

    expect(calls.queries).toEqual(['SELECT 1']);
  });

  it('signs in to the server, port, database and user the vault connection string names, with the password whole', async () => {
    const calls = standInDatabase();

    await databaseCheckFor(vaultConnectionString()).answer();

    expect(calls.settings[0]).toMatchObject({
      server: SERVER,
      port: 1433,
      database: DATABASE,
      user: USER,
      password: PASSWORD,
    });
  });

  it('keeps encryption and the server certificate check on, as the vault connection string asks', async () => {
    const calls = standInDatabase();

    await databaseCheckFor(vaultConnectionString()).answer();

    expect(calls.settings[0].options).toMatchObject({
      encrypt: true,
      trustServerCertificate: false,
    });
  });

  it('reads the local connection string, which spells the database and user Database and User Id', async () => {
    const calls = standInDatabase();

    expect(await databaseCheckFor(LOCAL_CONNECTION_STRING).answer()).toBe(
      'reached',
    );
    expect(calls.settings[0]).toMatchObject({
      server: 'localhost',
      database: DATABASE,
      user: 'sa',
      password: PASSWORD,
    });
  });

  it('gives the sign-in and the read 5 seconds each, not the 30 the connection string names, on one connection of its own', async () => {
    const calls = standInDatabase();

    await databaseCheckFor(vaultConnectionString()).answer();

    expect(calls.settings[0]).toMatchObject({
      connectionTimeout: DATABASE_CHECK_TIME_LIMIT_MS,
      requestTimeout: DATABASE_CHECK_TIME_LIMIT_MS,
      pool: { min: 0, max: 1 },
    });
  });

  it('answers not-reached, and logs the codes of why, when the database refuses the connection', async () => {
    const address = await refusedAddress();

    expect(
      await databaseCheckFor(vaultConnectionString(address)).answer(),
    ).toBe('not-reached');
    expect(warnings).toEqual([
      'Database check: the database was not reached (ESOCKET, ECONNREFUSED)',
    ]);
  });

  it(
    'answers not-reached when the database gives no answer within 5 seconds',
    async () => {
      silentServer = createServer((socket) => silentConnections.push(socket));
      await new Promise<void>((resolve) =>
        silentServer?.listen(0, '127.0.0.1', resolve),
      );
      const { port } = silentServer.address() as AddressInfo;
      const start = Date.now();

      expect(
        await databaseCheckFor(
          vaultConnectionString(`127.0.0.1,${port}`),
        ).answer(),
      ).toBe('not-reached');

      const seconds = (Date.now() - start) / 1000;
      expect(seconds).toBeGreaterThanOrEqual(4.9);
      expect(seconds).toBeLessThan(6.5);
      expect(warnings).toEqual([
        'Database check: the database did not answer within 5 seconds',
      ]);
    },
    DATABASE_CHECK_TIME_LIMIT_MS * 3,
  );

  it('answers not-reached when the server refuses the sign-in, and logs its number, not its message', async () => {
    standInDatabase(refusedSignIn(18456, `Login failed for user '${USER}'.`));

    expect(await databaseCheckFor(vaultConnectionString()).answer()).toBe(
      'not-reached',
    );
    expect(warnings).toEqual([
      'Database check: the database was not reached (ELOGIN, SQL error 18456)',
    ]);
  });

  it.each([
    [
      'the database refuses the connection',
      async () => vaultConnectionString(await refusedAddress()),
    ],
    [
      'a firewall refuses the sign-in',
      async () => {
        standInDatabase(
          refusedSignIn(
            40615,
            `Cannot open server '${SERVER}' requested by the login. Client with IP address '203.0.113.7' is not allowed to access the server.`,
          ),
        );
        return vaultConnectionString();
      },
    ],
    [
      'the connection string cannot be read',
      async () =>
        `Server=${SERVER};Database=${DATABASE};User ID=${USER};Connection Timeout=${PASSWORD}`,
    ],
  ])(
    'never logs the connection string, a name, an address or the password when %s',
    async (_, arrange) => {
      const connectionString = await arrange();

      await databaseCheckFor(connectionString).answer();

      expect(warnings).toHaveLength(1);
      for (const secret of [
        connectionString,
        SERVER,
        DATABASE,
        USER,
        PASSWORD,
        '127.0.0.1',
        '203.0.113.7',
      ]) {
        expect(warnings[0]).not.toContain(secret);
      }
    },
  );

  it('answers not-reached, and logs why, when the connection string cannot be read', async () => {
    const calls = standInDatabase();

    expect(
      await databaseCheckFor(
        `Server=${SERVER};Database=${DATABASE};Connection Timeout=${PASSWORD}`,
      ).answer(),
    ).toBe('not-reached');
    expect(calls.settings).toHaveLength(0);
    expect(warnings).toEqual([
      'Database check: the database was not reached (the connection string could not be read)',
    ]);
  });

  it.each([
    [
      'no server',
      `Initial Catalog=${DATABASE};User ID=${USER};Password=${PASSWORD};`,
    ],
    [
      'no database',
      `Server=tcp:${SERVER},1433;User ID=${USER};Password=${PASSWORD};`,
    ],
    [
      'no user',
      `Server=tcp:${SERVER},1433;Initial Catalog=${DATABASE};Password=${PASSWORD};`,
    ],
    [
      'no password',
      `Server=tcp:${SERVER},1433;Initial Catalog=${DATABASE};User ID=${USER};`,
    ],
    ['nothing it can use', 'not a connection string'],
  ])(
    'answers not-reached, without signing in, when the connection string names %s',
    async (_, connectionString) => {
      const calls = standInDatabase();

      expect(await databaseCheckFor(connectionString).answer()).toBe(
        'not-reached',
      );
      expect(calls.settings).toHaveLength(0);
      expect(warnings).toEqual([
        'Database check: the database was not reached (the connection string lacks its server, database, user or password)',
      ]);
    },
  );

  it('signs in afresh for every call, so a database that went down or a changed password shows at once', async () => {
    const calls = standInDatabase();
    const databaseCheck = databaseCheckFor(vaultConnectionString());

    await databaseCheck.answer();
    await databaseCheck.answer();

    expect(calls.settings).toHaveLength(2);
    expect(calls.closed).toBe(2);
  });

  it('answers not-reached, and logs no message, when the driver fails with an error that has no code', async () => {
    standInDatabase(() =>
      Promise.reject(new Error(`could not sign in with ${PASSWORD}`)),
    );

    expect(await databaseCheckFor(vaultConnectionString()).answer()).toBe(
      'not-reached',
    );
    expect(warnings).toEqual([
      'Database check: the database was not reached (a failure with no code)',
    ]);
  });

  it('answers reached even when closing the connection after the read fails', async () => {
    standInDatabase();
    jest
      .spyOn(ConnectionPool.prototype, 'close')
      .mockImplementation((() =>
        Promise.reject(new Error('the connection closed badly'))) as never);

    expect(await databaseCheckFor(vaultConnectionString()).answer()).toBe(
      'reached',
    );
    expect(warnings).toEqual([]);
  });
});
