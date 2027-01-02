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
  'install-on-the-build-machines-chip.js',
);

/** A package as the lock file names it when it comes from npm and runs nothing. */
const PLAIN = {
  resolved: 'https://registry.npmjs.org/plain/-/plain-1.0.0.tgz',
};

const WITH_SCRIPT = { ...PLAIN, hasInstallScript: true };

const ON_THE_BUILD_MACHINE = "installed on the build machine's own chip";

const ON_THE_IMAGES_CHIP = 'installed on that chip, under emulation';

// The Dockerfile installs the production packages with this program first. npm is played by a small
// stand-in, which writes down what it was asked for.
describe("the install of the production packages on the build machine's own chip", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'own-chip-'));
  });

  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const installFor = (
    chip: string,
    lock: object,
    { scripts = {}, npmEndsWith = 0 } = {},
  ) => {
    const calls = join(folder, 'calls');
    writeFileSync(
      join(folder, 'npm'),
      `#!/bin/sh\necho "$*" >> "${calls}"\nexit ${npmEndsWith}\n`,
    );
    chmodSync(join(folder, 'npm'), 0o755);
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts }));
    writeFileSync(join(folder, 'package-lock.json'), JSON.stringify(lock));

    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [INSTALL, chip],
      {
        cwd: folder,
        env: { ...process.env, PATH: `${folder}:${process.env.PATH}` },
        encoding: 'utf8',
      },
    );
    const asked = existsSync(calls) ? readFileSync(calls, 'utf8').trim() : '';
    return { status, stdout, stderr, asked };
  };

  it.each([
    ['arm64', 'arm64'],
    ['amd64', 'x64'],
  ])(
    'asks npm for the packages of the %s half, and to run none of their scripts',
    (chip, npmsName) => {
      const { status, stdout, asked } = installFor(chip, {
        packages: { '': {}, 'node_modules/plain': PLAIN },
      });

      expect(status).toBe(0);
      expect(asked).toBe(
        `ci --omit=dev --ignore-scripts --os=linux --cpu=${npmsName} --libc=musl`,
      );
      expect(stdout).toContain(
        `Production packages for ${chip}: ${ON_THE_BUILD_MACHINE}`,
      );
    },
  );

  it.each([
    [
      'a package with a script',
      { 'node_modules/bcrypt': WITH_SCRIPT },
      'bcrypt',
    ],
    [
      'a package with a script inside another package',
      { 'node_modules/ssh2/node_modules/@scope/native': WITH_SCRIPT },
      '@scope/native',
    ],
    [
      'an optional package with a script',
      { 'node_modules/cpu-features': { ...WITH_SCRIPT, optional: true } },
      'cpu-features',
    ],
    [
      'a package made for this chip with a script',
      {
        'node_modules/made-for-arm': {
          ...WITH_SCRIPT,
          os: ['linux'],
          cpu: ['arm64'],
          libc: ['musl'],
        },
      },
      'made-for-arm',
    ],
    [
      'a package made for any system with a script',
      {
        'node_modules/made-for-any': {
          ...WITH_SCRIPT,
          os: ['any'],
          cpu: 'any',
        },
      },
      'made-for-any',
    ],
    [
      'a package that names this chip in one word, with a script',
      { 'node_modules/arm-only': { ...WITH_SCRIPT, cpu: 'arm64' } },
      'arm-only',
    ],
    [
      'a package bundled inside another one, with a script',
      {
        'node_modules/a/node_modules/b': {
          inBundle: true,
          hasInstallScript: true,
        },
      },
      'b',
    ],
    [
      'a package from a git address',
      {
        'node_modules/forked': {
          resolved: 'git+ssh://git@github.com/a/b.git#1',
        },
      },
      'forked',
    ],
    [
      'a folder of the repository',
      { 'node_modules/shared': { resolved: 'libs/shared', link: true } },
      'shared',
    ],
  ])(
    "installs nothing for %s, and names it, since it needs the image's own chip",
    (_, packages, name) => {
      const { status, stdout, asked } = installFor('arm64', {
        packages: { '': {}, 'node_modules/plain': PLAIN, ...packages },
      });

      expect(status).toBe(0);
      expect(asked).toBe('');
      expect(stdout).toContain(ON_THE_IMAGES_CHIP);
      expect(stdout).toContain(`installed: ${name}.`);
    },
  );

  it.each([
    ['a development package', { dev: true }],
    ['a package for macOS', { os: ['darwin'] }],
    ['a package that names macOS in one word', { os: 'darwin' }],
    ['a package for the other chip', { cpu: ['x64'] }],
    ['a package that leaves this chip out', { cpu: ['!arm64'] }],
    ['a package for another C library', { libc: ['glibc'] }],
  ])(
    "installs on the build machine's chip when the only script is that of %s",
    (_, kind) => {
      const { stdout, asked } = installFor('arm64', {
        packages: {
          '': {},
          'node_modules/not-in-the-image': { ...WITH_SCRIPT, ...kind },
        },
      });

      expect(asked).toContain('--cpu=arm64');
      expect(stdout).toContain(ON_THE_BUILD_MACHINE);
    },
  );

  it("installs on the build machine's chip with a package whose script does nothing for any chip", () => {
    const { stdout, asked } = installFor('arm64', {
      packages: { '': {}, 'node_modules/protobufjs': WITH_SCRIPT },
    });

    expect(asked).toContain('--ignore-scripts');
    expect(stdout).toContain(ON_THE_BUILD_MACHINE);
  });

  it('installs nothing when the app runs a script of its own after an install, and names it', () => {
    const { stdout, asked } = installFor(
      'arm64',
      { packages: { '': {}, 'node_modules/plain': PLAIN } },
      { scripts: { postinstall: 'prisma generate', build: 'nest build' } },
    );

    expect(asked).toBe('');
    expect(stdout).toContain(
      'installed: the script postinstall in package.json.',
    );
  });

  it('installs nothing with a lock file of npm 6, which names no scripts', () => {
    const { stdout, asked } = installFor('arm64', {
      lockfileVersion: 1,
      dependencies: { plain: { version: '1.0.0' } },
    });

    expect(asked).toBe('');
    expect(stdout).toContain('package-lock.json is in the form of npm 6');
  });

  it('stops the build with the error code of npm', () => {
    const { status } = installFor(
      'arm64',
      { packages: { '': {}, 'node_modules/plain': PLAIN } },
      { npmEndsWith: 7 },
    );

    expect(status).toBe(7);
  });

  it('refuses a chip the image is not built for', () => {
    const { status, stderr, asked } = installFor('riscv64', { packages: {} });

    expect(status).toBe(2);
    expect(asked).toBe('');
    expect(stderr).toContain('amd64|arm64');
  });
});
