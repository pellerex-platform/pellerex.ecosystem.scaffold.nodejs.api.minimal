import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  allowedOriginsSchema,
  loadSecretsFromMount,
  refuseUnfilledTokens,
} from './config-file';

/**
 * Proves the scaffold reads Key Vault secrets key-per-file from the CSI tmpfs
 * mount path (NODE-D6) — the security best practice equivalent of .NET
 * `AddKeyPerFile`. The mount is simulated with a temp directory.
 */
describe('loadSecretsFromMount (CSI tmpfs file mount, NODE-D6)', () => {
  let mountDir: string;

  beforeEach(() => {
    mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csi-secrets-'));
    fs.writeFileSync(path.join(mountDir, 'DbConnectionString'), 'Server=db;Trusted=true\n');
    fs.writeFileSync(path.join(mountDir, 'API-KEY'), 'super-secret-key');
    process.env.ContainerMode = 'true';
    process.env.SECRETS_MOUNT_PATH = mountDir;
  });

  afterEach(() => {
    delete process.env.ContainerMode;
    delete process.env.SECRETS_MOUNT_PATH;
    fs.rmSync(mountDir, { recursive: true, force: true });
  });

  it('reads each secret file as key-per-file and trims whitespace', () => {
    const secrets = loadSecretsFromMount();
    expect(secrets.DbConnectionString).toBe('Server=db;Trusted=true');
    expect(secrets['API-KEY']).toBe('super-secret-key');
  });

  it('returns nothing when not in container mode (local dev uses config files / env)', () => {
    delete process.env.ContainerMode;
    expect(loadSecretsFromMount()).toEqual({});
  });

  it('returns nothing when the mount path is absent', () => {
    process.env.SECRETS_MOUNT_PATH = path.join(mountDir, 'does-not-exist');
    expect(loadSecretsFromMount()).toEqual({});
  });
});

// A browser names a website in its Origin header as http or https, the host and
// an optional port, so a website written any other way could never match one.
describe('the website list in the settings (cors.allowedOrigins)', () => {
  it('is empty when the settings name no website', () => {
    expect(allowedOriginsSchema.validate(undefined)).toEqual({ value: [] });
  });

  it.each([
    [[]],
    [['https://app.example.com']],
    [['http://localhost:5173', 'https://app.example.com:8443']],
  ])(
    'takes the websites as written when each is written as a browser names it: %j',
    (websites) => {
      expect(allowedOriginsSchema.validate(websites)).toEqual({
        value: websites,
      });
    },
  );

  it.each([
    'https://app.example.com/',
    'https://app.example.com/path',
    'https://app.example.com?page=2',
    'app.example.com',
    'ftp://app.example.com',
    '*',
    '',
  ])('refuses a website a browser could never send: %j', (website) => {
    const { error } = allowedOriginsSchema.validate([website]);

    expect(error?.message).toContain(
      'must be a website such as https://www.example.com',
    );
  });

  it('refuses a list that is not a list of websites', () => {
    expect(
      allowedOriginsSchema.validate('https://app.example.com').error,
    ).toBeDefined();
  });
});

// What EngineeringOps writes when it makes an app (ValueOrPlaceholder in its repo
// services): the resource's real name, or a placeholder for a resource the app was
// made without. A raw scaffold token means provisioning never filled the setting; the
// one here is a token no provisioning step fills, since EngineeringOps fills every real
// token in every file of a new app, this one included.
const VAULT_NAME = 'usr-k2j8f6d1q9w3e7r5-production';
const CONNECTION_STRING =
  'InstrumentationKey=00000000-0000-0000-0000-000000000000';
const NO_VAULT = '<production-keyvault-placeholder>';
const NO_MONITORING = '<production-connection-string-placeholder>';
const UNFILLED_TOKEN = '<a-token-provisioning-left-unfilled>';

describe('the boot check of the tokenised settings (refuseUnfilledTokens, NODE-D22)', () => {
  let logged: jest.SpyInstance;

  beforeEach(() => {
    logged = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logged.mockRestore();
  });

  it('starts quietly when the vault name and the monitoring connection are both filled', () => {
    expect(() =>
      refuseUnfilledTokens([
        ['keyVaultName', VAULT_NAME],
        ['appInsightsConnectionString', CONNECTION_STRING],
      ]),
    ).not.toThrow();
    expect(logged).not.toHaveBeenCalled();
  });

  it('starts and says so when the app was made without a vault', () => {
    expect(() =>
      refuseUnfilledTokens([
        ['keyVaultName', NO_VAULT],
        ['appInsightsConnectionString', CONNECTION_STRING],
      ]),
    ).not.toThrow();
    expect(logged).toHaveBeenCalledWith(
      `[config] keyVaultName is ${NO_VAULT}: the app was made without it, so it starts without it.`,
    );
  });

  it('starts and says so when the app was made without monitoring', () => {
    expect(() =>
      refuseUnfilledTokens([
        ['keyVaultName', VAULT_NAME],
        ['appInsightsConnectionString', NO_MONITORING],
      ]),
    ).not.toThrow();
    expect(logged).toHaveBeenCalledWith(
      `[config] appInsightsConnectionString is ${NO_MONITORING}: the app was made without it, so it starts without it.`,
    );
  });

  it('refuses to start when provisioning left a scaffold token unfilled, naming only that setting', () => {
    expect(() =>
      refuseUnfilledTokens([
        ['keyVaultName', UNFILLED_TOKEN],
        ['appInsightsConnectionString', NO_MONITORING],
      ]),
    ).toThrow(
      '[config] unsubstituted scaffold token(s) at boot: keyVaultName; provisioning tokenisation incomplete.',
    );
  });

  it('refuses to start when a placeholder sits inside a longer value, which is only half filled', () => {
    expect(() =>
      refuseUnfilledTokens([
        ['appInsightsConnectionString', `InstrumentationKey=${NO_MONITORING}`],
      ]),
    ).toThrow(
      'unsubstituted scaffold token(s) at boot: appInsightsConnectionString;',
    );
  });
});
