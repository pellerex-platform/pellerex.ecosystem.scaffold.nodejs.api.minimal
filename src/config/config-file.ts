import * as fs from 'fs';
import * as Joi from 'joi';
import * as path from 'path';

/**
 * Resolves the application environment used to pick `config.{env}.json`.
 *
 * `APP_ENV` selects the config file (development | staging | qualityassurance |
 * production). It is intentionally separate from `NODE_ENV`, which only carries
 * the Node runtime mode (`production` in every deployed environment — NODE-D14).
 */
export function resolveAppEnv(): string {
  return process.env.APP_ENV || process.env.NODE_ENV || 'development';
}

/** Reads and parses the tokenised `config.{env}.json` shipped in the image. */
export function loadConfigFile(): Record<string, any> {
  const env = resolveAppEnv();
  const file = path.join(process.cwd(), `config.${env}.json`);
  try {
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, any>;
    }
    // eslint-disable-next-line no-console
    console.warn(`[config] config file not found: ${file}`);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(`[config] failed to read ${file}:`, error);
  }
  return {};
}

/**
 * NODE-D6 — read Key Vault secrets from the CSI driver's in-memory tmpfs file
 * mount, key-per-file (the Node equivalent of .NET `AddKeyPerFile`). Each secret
 * is a separate file whose name is the key and whose content is the value. The
 * tmpfs mount never touches etcd and is not exposed in the process env.
 *
 * Only active in container mode; for local development secrets come from
 * `config.{env}.json` / env vars instead.
 */
export function loadSecretsFromMount(): Record<string, string> {
  const secrets: Record<string, string> = {};

  const containerMode = process.env.ContainerMode === 'true';
  if (!containerMode) {
    return secrets;
  }

  const mountPath = process.env.SECRETS_MOUNT_PATH || '/mnt/secrets-store';
  try {
    if (!fs.existsSync(mountPath)) {
      // eslint-disable-next-line no-console
      console.warn(`[secrets] mount path not found: ${mountPath}`);
      return secrets;
    }

    for (const entry of fs.readdirSync(mountPath)) {
      // CSI may surface symlinks under ..data; only read regular files / symlinks to files.
      if (entry.startsWith('..')) {
        continue;
      }
      const full = path.join(mountPath, entry);
      try {
        if (fs.statSync(full).isFile()) {
          secrets[entry] = fs.readFileSync(full, 'utf-8').trim();
        }
      } catch {
        // skip unreadable entries
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      `[secrets] loaded ${Object.keys(secrets).length} secret(s) from ${mountPath}: ${Object.keys(secrets).join(', ')}`,
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[secrets] error reading mount:', error);
  }

  return secrets;
}

/** What the app says when it refuses a website in the list below. */
const REFUSED_WEBSITE_MESSAGE =
  '{{#label}} must be a website such as https://www.example.com, with no path and no trailing slash';

/**
 * The websites a browser may call the app from: `cors.allowedOrigins` in
 * `config.{env}.json`, checked at boot (configuration.ts) the way validation.ts
 * checks the environment. Each is a website as a browser names it in its Origin
 * header (http or https, the host and an optional port, with no path and no
 * trailing slash), so a website written any other way stops the app from
 * starting instead of never matching. Empty when the settings name none. It sits
 * here, not in validation.ts, because validation.ts holds the port token until
 * an app is made, so a test of the template could not load it.
 */
export const allowedOriginsSchema = Joi.array()
  .items(
    Joi.string()
      .pattern(/^https?:\/\/[^/?#\s]+$/)
      .messages({
        'string.empty': REFUSED_WEBSITE_MESSAGE,
        'string.pattern.base': REFUSED_WEBSITE_MESSAGE,
      }),
  )
  .default([]);

/** True if the value still contains an unsubstituted scaffold token, e.g. `<staging-keyvault-name>`. */
export function isUnsubstitutedToken(value: unknown): boolean {
  return typeof value === 'string' && /<[a-z0-9-]+>/i.test(value);
}

/**
 * True if the whole value is the placeholder EngineeringOps writes in place of a resource
 * the app was made without, e.g. `<production-keyvault-placeholder>` for an app with no
 * vault (`ValueOrPlaceholder` in its GitHubRepoService and AzureDevOpsRepoService). Such an
 * app starts without that resource, as the Python template's app does.
 */
function isProvisioningPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && /^<[a-z0-9-]+-placeholder>$/i.test(value);
}

/**
 * Refuses to start (NODE-D22) when a tokenised setting still holds a scaffold token that
 * provisioning never filled, so the app never serves traffic half-tokenised. A placeholder
 * (isProvisioningPlaceholder) passes with one log line: the app was made without that
 * resource and starts without it. Each setting is its name and its value.
 */
export function refuseUnfilledTokens(settings: Array<[string, string]>): void {
  for (const [name, value] of settings) {
    if (isProvisioningPlaceholder(value)) {
      // eslint-disable-next-line no-console
      console.log(
        `[config] ${name} is ${value}: the app was made without it, so it starts without it.`,
      );
    }
  }

  const unfilled = settings
    .filter(
      ([, value]) =>
        isUnsubstitutedToken(value) && !isProvisioningPlaceholder(value),
    )
    .map(([name]) => name);

  if (unfilled.length > 0) {
    throw new Error(
      `[config] unsubstituted scaffold token(s) at boot: ${unfilled.join(', ')}; provisioning tokenisation incomplete.`,
    );
  }
}
