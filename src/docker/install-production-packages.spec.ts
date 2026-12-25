import { spawnSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const INSTALL = join(
  __dirname,
  '..',
  '..',
  'docker',
  'install-production-packages.sh',
);

// The longest one run of the script may take: more than its three tries together.
const LONGEST_RUN_MS = 40_000;

jest.setTimeout(LONGEST_RUN_MS);

/** How npm ends when it hangs: not by itself, so only its limit ends it. */
const HANGS = 'exec sleep 15';

/**
 * The limit of a try that hangs, in seconds: short, since the test waits for it, but long enough for
 * the stand-in to start and write its line on a busy machine.
 */
const LIMIT_WHEN_NPM_HANGS = '3';

/** The limit of any other try, in seconds: long enough for a busy machine, and never waited for. */
const LIMIT_WHEN_NPM_ENDS = '10';

// The Dockerfile installs the production packages with this script. npm is played by a small stand-in,
// which writes one line each time it runs, so each test says how each try ends.
describe('the install of the production packages', () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'install-'));
  });

  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const installWhenNpm = (...tries: string[]) => {
    const calls = join(folder, 'calls');
    const cases = tries
      .map((outcome, index) => `${index + 1}) ${outcome} ;;`)
      .join('\n');
    const npm = `#!/bin/sh\necho "$*" >> "${calls}"\ncase $(wc -l < "${calls}" | tr -d ' ') in\n${cases}\nesac\n`;
    writeFileSync(join(folder, 'npm'), npm);
    chmodSync(join(folder, 'npm'), 0o755);
    const limits = [0, 1, 2].map((index) =>
      tries[index] === HANGS ? LIMIT_WHEN_NPM_HANGS : LIMIT_WHEN_NPM_ENDS,
    );

    const { status, stdout, stderr } = spawnSync('sh', [INSTALL, ...limits], {
      env: {
        ...process.env,
        PATH: `${folder}:${process.env.PATH}`,
      },
      encoding: 'utf8',
      timeout: LONGEST_RUN_MS,
    });
    const asked = existsSync(calls)
      ? readFileSync(calls, 'utf8').trim().split('\n')
      : [];
    return { status, stdout, stderr, asked };
  };

  it('runs npm ci once, without the development packages, when nothing goes wrong', () => {
    const { status, stdout, asked } = installWhenNpm('exit 0');

    expect(status).toBe(0);
    expect(asked).toEqual(['ci --omit=dev']);
    expect(stdout).toContain('Production packages installed on try 1 of 3.');
  });

  it('kills an install that hangs, says so, and installs again', () => {
    const { status, stdout, stderr, asked } = installWhenNpm(HANGS, 'exit 0');

    expect(status).toBe(0);
    expect(asked).toHaveLength(2);
    expect(stderr).toContain(
      'Try 1 of 3 to install the production packages was killed',
    );
    expect(stdout).toContain('Production packages installed on try 2 of 3.');
  });

  it.each(['ILL', 'ABRT', 'SEGV'])(
    'installs again when the install crashes (%s)',
    (signal) => {
      const { status, stderr, asked } = installWhenNpm(
        `kill -${signal} $$`,
        'exit 0',
      );

      expect(status).toBe(0);
      expect(asked).toHaveLength(2);
      expect(stderr).toContain(
        'Try 1 of 3 to install the production packages crashed',
      );
    },
  );

  it('stops the build at once, with the error code of npm, when npm reports an error itself', () => {
    const { status, stderr, asked } = installWhenNpm('exit 7', 'exit 0');

    expect(status).toBe(7);
    expect(asked).toHaveLength(1);
    expect(stderr).toContain(
      'npm could not install the production packages (code 7)',
    );
  });

  it('stops the build when the last try hangs too', () => {
    const { status, stderr, asked } = installWhenNpm(HANGS, HANGS, HANGS);

    expect(status).toBe(1);
    expect(asked).toHaveLength(3);
    expect(stderr).toContain('No tries left');
  });
});
