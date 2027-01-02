// Installs the production packages on the build machine's own chip, for the chip of the image half
// being built: npm picks the packages made for that chip and runs none of their code. So no Node.js
// runs under emulation, where the emulator can crash it, each try at the same place.
//
// A package that runs a script of its own while it is installed (bcrypt, better-sqlite3) builds or
// fetches its native code for the chip that script runs on. With such a package nothing is installed
// here, and the Dockerfile's next stage installs on the image's own chip
// (install-production-packages.sh). The build's log says which of the two it was, and why.
//
// Run by the Dockerfile's prod-packages stage beside package.json and package-lock.json:
//   node docker/install-on-the-build-machines-chip.js <the image's chip, as Docker names it>
const { spawnSync } = require('child_process');
const { readFileSync } = require('fs');

// The chips the image is built for, as Docker names them, each with npm's name for it.
const NPM_NAMES_OF_CHIPS = { amd64: 'x64', arm64: 'arm64' };

// The image is Alpine Linux, whose C library is musl.
const SYSTEM = 'linux';
const C_LIBRARY = 'musl';

// The scripts npm runs for the app itself when it installs its packages.
const SCRIPTS_OF_AN_INSTALL = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
];

// Packages whose script does nothing for any chip, so it is left out. protobufjs only prints a line
// about the version an app asks for. Add a package only after reading its script.
const PACKAGES_WHOSE_SCRIPT_IS_LEFT_OUT = ['protobufjs'];

// Whether a package's list (os, cpu or libc in the lock file) lets a name in, read as npm reads it: no
// list and the single word any let in all, an entry that starts with ! keeps one out, and a list of
// one may stand there as a plain word.
const letsIn = (listOrWord, name) => {
  const list = [listOrWord || 'any'].flat();

  return (
    (list.length === 1 && list[0] === 'any') ||
    (!list.includes(`!${name}`) &&
      (list.includes(name) || list.every((entry) => entry.startsWith('!'))))
  );
};

// What has to run, or be built, on the image's own chip: one line of words for each.
const findWhatNeedsTheImagesChip = (app, lock, chip) => {
  // Lock files of npm 6 and older do not say which packages run a script.
  if (!lock.packages) {
    return ['package-lock.json is in the form of npm 6, which does not say'];
  }

  const scriptsOfTheApp = SCRIPTS_OF_AN_INSTALL.filter(
    (script) => app.scripts?.[script],
  ).map((script) => `the script ${script} in package.json`);

  const packages = Object.entries(lock.packages)
    .filter(
      ([path, entry]) =>
        path !== '' &&
        !entry.dev &&
        letsIn(entry.os, SYSTEM) &&
        letsIn(entry.cpu, chip) &&
        letsIn(entry.libc, C_LIBRARY),
    )
    .map(([path, entry]) => ({
      name: path.split('node_modules/').pop(),
      entry,
    }))
    .filter(({ name, entry }) =>
      entry.hasInstallScript
        ? !PACKAGES_WHOSE_SCRIPT_IS_LEFT_OUT.includes(name)
        : // A folder of the repository or a git address: npm may build it while it installs it.
          !entry.inBundle && !/^https?:/.test(entry.resolved ?? ''),
    )
    .map(({ name }) => name);

  return [...scriptsOfTheApp, ...new Set(packages)];
};

const dockersName = process.argv[2];
const chip = NPM_NAMES_OF_CHIPS[dockersName];

if (!chip) {
  console.error(
    `Usage: install-on-the-build-machines-chip.js <${Object.keys(NPM_NAMES_OF_CHIPS).join('|')}>`,
  );
  process.exit(2);
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const needsTheImagesChip = findWhatNeedsTheImagesChip(
  readJson('package.json'),
  readJson('package-lock.json'),
  chip,
);

if (needsTheImagesChip.length > 0) {
  console.log(
    `Production packages for ${dockersName}: installed on that chip, under emulation when the build machine has another one. These run or are built while they are installed: ${needsTheImagesChip.join(', ')}.`,
  );
  process.exit(0);
}

console.log(
  `Production packages for ${dockersName}: installed on the build machine's own chip, with no emulation. None of them needs a script run on ${dockersName}.`,
);

const { status } = spawnSync(
  'npm',
  [
    'ci',
    '--omit=dev',
    '--ignore-scripts',
    `--os=${SYSTEM}`,
    `--cpu=${chip}`,
    `--libc=${C_LIBRARY}`,
  ],
  { stdio: 'inherit' },
);

process.exit(status ?? 1);
