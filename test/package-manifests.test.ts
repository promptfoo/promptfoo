import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { intersects, minVersion, satisfies, validRange } from 'semver';
import { describe, expect, it } from 'vitest';
import packageJson from '../package.json';
import { extractModuleReferences, extractModuleSpecifiers } from '../scripts/architectureUtils';

type PackageManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  acceptDependencies?: Record<string, string>;
  overrides?: PackageOverrides;
};

type PackageOverrides = {
  [selector: string]: string | PackageOverrides;
};

type PackageLockManifest<T> = {
  packages: Record<string, T>;
};

type LockedPackage = {
  name?: string;
  version?: string;
  integrity?: string;
  resolved?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  acceptDependencies?: Record<string, string>;
};

function readPackageJson<T>(relativePath: string): T {
  return JSON.parse(fs.readFileSync(relativePath, 'utf8')) as T;
}

function findKnownBadRanges(
  manifest: PackageManifest,
  knownBadReleases: ReadonlyMap<string, string>,
): string[] {
  const { dependencies, devDependencies, optionalDependencies, peerDependencies } = manifest;
  const ranges = [dependencies, devDependencies, optionalDependencies].flatMap((declared) =>
    Object.entries(declared ?? {}),
  );

  const resolveOverrideRange = (value: string): string => {
    if (!value.startsWith('$')) {
      return value;
    }
    const reference = value.slice(1);
    // Match npm's direct dependency reference lookup order.
    const range =
      devDependencies?.[reference] ??
      optionalDependencies?.[reference] ??
      dependencies?.[reference] ??
      peerDependencies?.[reference];
    if (range === undefined) {
      throw new Error(`Unable to resolve override reference ${value}`);
    }
    return range;
  };

  const collectOverrides = (overrides: PackageOverrides, parentName?: string): void => {
    for (const [selector, value] of Object.entries(overrides)) {
      // Separate version selectors from package names while preserving scope names.
      const versionStart = selector.indexOf('@', 1);
      const name =
        selector === '.'
          ? parentName
          : versionStart === -1
            ? selector
            : selector.slice(0, versionStart);
      if (typeof value !== 'string') {
        // npm uses a qualified key's range as its implicit self override when '.' is absent.
        // Bare names and '*' selectors leave the dependency's original range unchanged.
        const keyRange = versionStart === -1 ? '*' : selector.slice(versionStart + 1) || '*';
        if (name && value['.'] === undefined && keyRange !== '*') {
          ranges.push([name, keyRange]);
        }
        collectOverrides(value, name);
        continue;
      }
      if (!name) {
        continue;
      }
      ranges.push([name, resolveOverrideRange(value)]);
    }
  };
  collectOverrides(manifest.overrides ?? {});

  return ranges
    .map(([name, range]): [string, string] => {
      if (!/^npm:/i.test(range)) {
        return [name, range];
      }
      // Aliases resolve the target package, regardless of the dependency or override key.
      const target = range.slice(4);
      const versionStart = target.indexOf('@', 1);
      return versionStart === -1
        ? [target, '*']
        : [target.slice(0, versionStart), target.slice(versionStart + 1) || '*'];
    })
    .filter(([name, range]) => {
      const badRange = knownBadReleases.get(name);
      if (badRange && name === '@azure/msal-node') {
        // Review historical ranges that overlap MSAL's beta interval, even if npm would skip the beta.
        // Normalize supported stable shorthands before comparing their bounds.
        const declared = validRange(range);
        return !declared || intersects(declared, badRange, { includePrerelease: true });
      }
      return badRange && validRange(range) && intersects(range, badRange);
    })
    .map(([name, range]) => `${name}@${range}`);
}

function collectLockfileReleaseChecks(
  lockfile: PackageLockManifest<LockedPackage>,
  knownBadReleases: ReadonlyMap<string, string>,
): { id: string; name: string; affected: boolean }[] {
  return Object.entries(lockfile.packages).flatMap(([installPath, { name, version }]) => {
    // npm records an alias target's actual package name separately from its install path.
    const packageName = name ?? installPath.split('node_modules/').at(-1)!;
    const badRange = knownBadReleases.get(packageName);
    if (!badRange || !version) {
      return [];
    }
    const affected = satisfies(version, badRange, {
      includePrerelease: packageName === '@azure/msal-node',
    });
    return [{ id: `${installPath}@${version}`, name: packageName, affected }];
  });
}

// Retire this exception when the published Azure Identity range no longer permits this release.
function isReviewedMsalInstall(
  path: string,
  lockfile: PackageLockManifest<LockedPackage>,
  { id, name }: { id: string; name: string },
): boolean {
  const identity = lockfile.packages['node_modules/@azure/identity'];
  const msal = '@azure/msal-node';
  return (
    path === 'package-lock.json' &&
    name === msal &&
    id === 'node_modules/@azure/identity/node_modules/@azure/msal-node@6.0.1' &&
    identity?.version === '4.13.3' &&
    identity.resolved === 'https://registry.npmjs.org/@azure/identity/-/identity-4.13.3.tgz' &&
    identity.integrity ===
      'sha512-zGQPtqvXPgSA8yfV2CkIQ1qirqk0p9AIVpC5uEkdXQYcKl07QHvyaGYRnZOk0AsQUmxNb4wfkcwY5di8Z5xa9A==' &&
    (identity.name ?? '@azure/identity') === '@azure/identity' &&
    identity.dependencies?.[msal] === '^6.0.0' &&
    identity.optionalDependencies?.[msal] === undefined &&
    identity.acceptDependencies?.[msal] === undefined
  );
}

// Scan the whole Dockerfile, not just RUN lines, so heredoc bodies and exec-form RUNs count.
function dockerNpmCommands(dockerfile: string) {
  const instructions = dockerfile
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
    .replace(/\\\r?\n/g, ' ')
    // Normalize literal shell spelling so n\\pm and n'p'm cannot hide npm.
    // This intentionally errs toward rejecting quoted command-like text.
    .replace(/\\(.)/g, '$1')
    .replace(/["']/g, '');
  // Stop at every shell separator and substitution so each nested npm is checked separately.
  return [...instructions.matchAll(/(?<![\w.-])npm\b([^;&|()`\n]*)/g)].map(([, text]) =>
    text.trim().split(/\s+/),
  );
}

function rejectedDockerCommands(commands: string[][]) {
  const npm = process.env.npm_execpath?.endsWith('npm-cli.js')
    ? process.env.npm_execpath
    : execSync('npm exec --offline --call "node -p process.env.npm_execpath"', {
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
  return commands
    .filter(([command, ...args]) => {
      if (command === 'ci') {
        // Let npm interpret negation, abbreviations and repeated options just as it does for ci.
        const enabled = execFileSync(
          process.execPath,
          [npm, 'config', 'get', 'ignore-scripts', ...args],
          {
            encoding: 'utf8',
            env: { ...process.env, npm_config_ignore_scripts: 'false' },
            stdio: 'pipe',
          },
        );
        return enabled.trim() !== 'true';
      }
      if (command === 'rebuild') {
        // Package names and globs can rebuild untrusted nested dependencies.
        return args.length !== 1 || args[0] !== './node_modules/esbuild';
      }
      if (command === 'pkg') {
        return args.length !== 2 || args[0] !== 'delete' || args[1] !== 'devDependencies';
      }
      // Require global options to follow a recognized subcommand.
      return command !== 'run';
    })
    .map((args) => ['npm', ...args].join(' '));
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || (dir === 'src' && entry.name === 'app')) {
      return [];
    }
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(file);
    }
    return /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) ? [file] : [];
  });
}

const TYPESCRIPT_SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
// Advisory fixes and compromised publishes Promptfoo has already moved past. CI does not gate
// on `npm audit`, so this keeps a nested install, lockfile refresh, or widened range from
// reintroducing one. Add the affected range when shipping a fix; this is not an audit.
const KNOWN_BAD_RELEASES = new Map([
  ['@azure/msal-node', '>=5.0.0-beta.0 <7.1.0'], // GHSA-xcx6-jx8p-x3h5
  ['@babel/generator', '>=7.0.0 <7.29.15 || >=8.0.0-alpha.0 <8.1.3'], // GHSA-3fx7-qvcv-cffr
  ['@cacheable/utils', '2.5.1'], // Shai-Hulud compromise (#10301)
  // Also covers GHSA-frvp-7c67-39w9, GHSA-9mqv-5hh9-4cgg, and GHSA-rmxm-3fg6-px4f.
  // GHSA-jpvv-r467-5p4w, GHSA-7v5p-43qr-wch5, and GHSA-qv5m-9pm6-hqp3.
  // GHSA-fj57-4f93-cfw6, GHSA-8wcc-wqxr-28qp, and GHSA-qhm2-7mpr-ghjp.
  ['@hono/node-server', '<2.1.11'],
  ['@modelcontextprotocol/sdk', '<1.32.0'], // GHSA-6prh-2h8m-c8cw
  // GHSA-p9cv-8g75-4xcg, GHSA-7m4x-rv66-mxhh, GHSA-rq2p-q7c4-6g27.
  // GHSA-rq2p-q7c4-6g27 marks 2.4.0 fixed; upstream release v2.6.0 adds Windows
  // listing checks in filesystem 2.4.1. Transient swap-and-restore races remain.
  ['@modelcontextprotocol/server-filesystem', '<2.4.1 || >=2025.1.14 <=2026.8.31'],
  ['@simple-git/argv-parser', '<2.0.1'], // GHSA-v5rq-49vh-5v5c; upstream fixes VISUAL in 2.0.1
  ['basic-ftp', '<=6.2.3'], // GHSA-c475-qrg2-pj4r, GHSA-5pm8-86m8-9m6r, GHSA-r4jh-29pc-gfqr
  ['body-parser', '<1.20.9 || >=2.0.0 <2.4.0'], // GHSA-27r3-jxmh-p828
  ['cache-manager', '7.2.10'], // Shai-Hulud compromise (#10301)
  ['cacheable-request', '13.0.20'], // Shai-Hulud compromise (#10301)
  ['csv-parse', '<7.0.2'], // GHSA-8cw4-87c7-c6xx
  ['dompurify', '<3.5.0'], // GHSA-c6gr-qvv4-5v3f, GHSA-mrv2-3pqr-j5jr, GHSA-cg2g-xh64-v4q7, GHSA-hrxw-jjj6-2g2j
  ['drizzle-orm', '<0.45.2 || >=1.0.0-beta.2 <1.0.0-beta.20'], // GHSA-gpj5-g38j-94v9
  ['express-rate-limit', '>=8.0.0 <8.0.2 || 8.1.0 || >=8.2.0 <8.2.2'], // GHSA-46wh-pxpv-q5gq
  ['extract-zip', '<=2.0.1'], // GHSA-jmr9-qjv8-65gv, GHSA-7pqw-9j4j-h8q3
  ['fast-uri', '<2.4.8 || >=3.0.0 <3.1.9 || >=4.0.0 <4.2.3'], // GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr, GHSA-xhq7-xmqj-769h, GHSA-333x-w4r6-6crp
  ['fast-xml-builder', '<=1.3.1'], // GHSA-g62r-xqpr-7fwx, GHSA-h3p6-m7c4-2ccm; depth and enabled sanitizer fixes.
  ['fast-xml-parser', '<=5.12.0'], // GHSA-7cfw-w2rf-f3jc; XML validator fixes.
  ['glob', '>=13.0.5 <14.0.6'], // GHSA-qxr8-q827-836c; includes 14.0.2 (GHSA-g3hv-75wg-m249)
  ['image-size', '>=0.6.3 <=2.0.2'], // GHSA-5p2g-fcmc-qvqq, GHSA-w3rx-r6r6-pgpr
  // Also covers GHSA-hxh3-vqpv-xpqv and GHSA-5r4p-p66f-jhc7.
  // GHSA-4m76-xfj5-7975, GHSA-46wx-v44x-9hh2, GHSA-h7mg-cq63-vhpq,
  // GHSA-4h7h-rv7c-7m2v, GHSA-3gg2-335m-rxc6.
  // GHSA-92p4-j3wq-jmqx, GHSA-39q9-qp46-w8xg, GHSA-h25j-2p75-qj33, GHSA-74fm-fwc7-3fwp.
  // Hono 4.13.23 fixes reserved methods, constrained alternatives, and scheme-less paths.
  ['hono', '<4.13.23'],
  ['http-proxy-middleware', '>=2.0.9 <=2.0.10'], // GHSA-vp89-2qrg-8fwc; bounded body-helper range.
  ['ibm-cloud-sdk-core', '5.6.3'], // Escaped quotes expose JSON secret suffixes in debug logs (#11472)
  ['js-yaml', '<3.15.2 || >=4.0.0 <4.3.2 || >=5.0.0 <5.2.3'], // #10356, GHSA-2883-xcg3-v3hh
  ['keyv', '6.0.0'], // Shai-Hulud compromise (#10301)
  ['minimatch', '>=11.0.0 <=11.0.9'], // GHSA-cf2h-pxjq-68xw, GHSA-hqmv-qgp3-jx75, GHSA-3924-r96c-gp9w
  ['parse5', '>=8.0.0 <8.1.1'], // Parser and serializer security fixes released in 8.1.1.
  ['postcss-selector-parser', '<6.1.5 || >=7.0.0 <7.1.6'], // GHSA-rj75-hqrm-r3gf
  ['react-router', '>=7.0.0 <7.18.5 || >=8.0.0 <8.5.1'], // GHSA-2rq8-3rm6-2w8f, GHSA-qhgm-jj2j-75wj
  ['serialize-javascript', '<7.1.3'], // GHSA-gfhx-hw2g-v5hg, GHSA-m5mm-p8h7-m29v
  ['sharp', '<0.35.5'], // GHSA-wq5f-xc86-pv6w (bundled librsvg)
  ['simple-git', '<=3.36.0'], // GHSA-858h-whjf-mvg5
  ['smol-toml', '<=1.8.0'], // GHSA-r4xh-jqrq-34v2
  [
    'storybook',
    '>=8.0.0 <8.6.19 || >=9.0.0 <9.1.21 || >=10.0.0 <10.6.2 || >=11.0.0-alpha.0 <11.0.0-alpha.6',
  ], // GHSA-f2ph-cmg5-wxc8
  ['terser', '5.51.2'], // GHSA-6jpm-p5cq-9q44; inspected affected release, not the contradictory patched range.
  // GHSA-mqg3-3v4r-cm32, GHSA-7xg3-fphp-28hg, GHSA-5rm8-gv32-r954,
  // GHSA-9v6h-8rgp-m69f, GHSA-3g9m-rv3r-w5w2, GHSA-r4pc-4jcp-7pqc, GHSA-3xpg-4rpp-hhhm.
  ['undici', '<7.30.2 || >=8.0.0 <8.12.4'],
  // GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr.
  ['ws', '<5.2.8 || >=6.0.0 <6.2.7 || >=7.0.0 <7.5.14 || >=8.0.0 <8.23.0'],
]);

describe('package manifests', () => {
  it.each([
    ['src/app/package.json', ['@vitest/browser', 'dedent', 'fast-deep-equal', 'zod']],
    ['site/package.json', ['ajv']],
  ] as const)('declares direct imports in their owning workspace: %s', (manifest, dependencies) => {
    const workspace = readPackageJson<PackageManifest>(manifest);
    const declaredDependencies = {
      ...workspace.dependencies,
      ...workspace.devDependencies,
      ...workspace.optionalDependencies,
    };

    for (const dependency of dependencies) {
      expect(declaredDependencies, manifest).toHaveProperty(dependency);
    }
  });

  it.each([
    ['examples/redteam-mcp-agent/package.json', '@modelcontextprotocol/sdk'],
    ['examples/simple-mcp/package.json', '@modelcontextprotocol/sdk'],
    ['examples/config-websockets/basic/test-server/package.json', 'ws'],
    ['examples/config-websockets/streaming/server/package.json', 'ws'],
  ])('declares the standalone runtime dependency for %s', (manifest, dependency) => {
    const example = readPackageJson<PackageManifest>(manifest);
    expect(example.dependencies, manifest).toHaveProperty(dependency);
  });

  it('publishes the lightweight contracts subpath', () => {
    expect(packageJson.exports?.['./contracts']).toEqual({
      import: {
        types: './dist/src/contracts.d.ts',
        default: './dist/src/contracts.js',
      },
      require: {
        types: './dist/src/contracts.d.cts',
        default: './dist/src/contracts.cjs',
      },
    });
    expect(packageJson.typesVersions?.['*']?.contracts).toEqual(['dist/src/contracts.d.ts']);
  });

  it('keeps the contracts subpath extension-safe for emitted ESM', () => {
    const files = ['src/contracts.ts', ...sourceFiles('src/contracts')];
    const offenders = files.flatMap((file) => {
      const contents = fs.readFileSync(file, 'utf8');
      return extractModuleSpecifiers(contents, file)
        .filter((specifier) => {
          const ext = path.posix.extname(specifier);
          return specifier.startsWith('.') && (!ext || TYPESCRIPT_SOURCE_EXTENSIONS.has(ext));
        })
        .map((specifier) => `${file}: ${specifier}`);
    });

    expect(offenders).toEqual([]);
  });

  it('pins root TypeScript compilation to noEmit', () => {
    expect(readPackageJson('tsconfig.json')).toHaveProperty('compilerOptions.noEmit', true);
  });

  const renovateConfig = readPackageJson<{
    npmrc: string;
    packageRules: Array<{
      matchDatasources?: string[];
      minimumReleaseAge?: string;
      enabled?: boolean;
      matchManagers?: string[];
      matchFileNames?: string[];
      matchPackageNames?: string[];
      matchCurrentValue?: string;
    }>;
  }>('renovate.json');

  it('applies the npm release-age policy to Renovate lockfile maintenance', () => {
    const npmReleaseAgeRule = renovateConfig.packageRules?.find((rule) =>
      rule.matchDatasources?.includes('npm'),
    );

    expect(npmReleaseAgeRule?.minimumReleaseAge).toBe('10 days');
    expect(renovateConfig.npmrc).toMatch(/^min-release-age=10$/m);
  });

  it('applies Python example safeguards even when Renovate selects Poetry for pyproject.toml', () => {
    const { packageRules } = readPackageJson<{
      packageRules: Array<{
        matchPackageNames?: string[];
        matchCurrentValue?: string;
        allowedVersions?: string;
      }>;
    }>('renovate.json');
    expect(packageRules).toContainEqual(
      expect.objectContaining({
        matchManagers: expect.arrayContaining(['pip_requirements', 'pep621', 'poetry']),
        matchFileNames: ['examples/**/requirements*.txt', 'examples/**/pyproject.toml'],
        schedule: ['before 6am on the first day of the month'],
        minimumReleaseAge: '10 days',
      }),
    );

    const ceiling = packageRules.find((rule) =>
      rule.matchPackageNames?.includes('opentelemetry-api'),
    );
    expect(ceiling).toMatchObject({
      matchDatasources: ['pypi'],
      matchFileNames: [
        'examples/redteam-api-top-10/pyproject.toml',
        'examples/integration-browser/headless/requirements.txt',
      ],
      allowedVersions: expect.stringMatching(/^</),
    });
    expect(ceiling).not.toHaveProperty('matchManagers');
    expect(ceiling?.matchCurrentValue).toMatch(/^\/.*\/$/);
    const currentRange = new RegExp(ceiling!.matchCurrentValue!.slice(1, -1));
    // Build fixture ranges from the policy so lifting the example's ceiling remains possible.
    expect(`>=0.1,${ceiling!.allowedVersions}`).toMatch(currentRange);
    expect('>=0.1').not.toMatch(currentRange);
  });

  function protectedNodeRule(workflow: string) {
    return renovateConfig.packageRules.find(
      (rule) =>
        rule.enabled === false &&
        rule.matchManagers?.includes('github-actions') &&
        rule.matchFileNames?.includes(workflow) &&
        ['node', 'actions/node-versions'].every((name) => rule.matchPackageNames?.includes(name)),
    );
  }

  it('keeps Renovate from automatically changing the code-scan runtime', () => {
    expect(protectedNodeRule('.github/workflows/promptfoo-code-scan.yml')).toBeDefined();
  });

  it('keeps private npm registry endpoints out of the published lockfile', () => {
    const packageLock =
      readPackageJson<PackageLockManifest<{ resolved?: string }>>('package-lock.json');
    const privateRegistryPackages = Object.entries(packageLock.packages)
      .filter(([, packageInfo]) => {
        if (!packageInfo.resolved || !URL.canParse(packageInfo.resolved)) {
          return false;
        }

        const hostname = new URL(packageInfo.resolved).hostname;
        return (
          hostname === 'internal.api.openai.org' || hostname.endsWith('.internal.api.openai.org')
        );
      })
      .map(([packagePath]) => packagePath);

    expect(privateRegistryPackages).toEqual([]);
  });

  it('limits known-bad lockfile installs to documented exceptions', () => {
    const installs = ['package-lock.json', 'code-scan-action/package-lock.json'].flatMap((path) => {
      const lockfile = readPackageJson<PackageLockManifest<LockedPackage>>(path);
      return collectLockfileReleaseChecks(lockfile, KNOWN_BAD_RELEASES).map((check) => ({
        id: `${path}: ${check.id}`,
        unexpected: check.affected && !isReviewedMsalInstall(path, lockfile, check),
      }));
    });

    expect(installs.length).toBeGreaterThan(0);
    expect(installs.filter(({ unexpected }) => unexpected).map(({ id }) => id)).toEqual([]);
  });

  const affected = new Map([
    ['leaf', '<2.0.0'],
    ['@fixture/leaf', '<2.0.0'],
    ['@azure/msal-node', '>=1.0.0-beta.0 <2.0.0'],
  ]);

  it('reports affected lockfile installs by resolved identity, including MSAL prereleases', () => {
    const packages = {
      'node_modules/alias': { name: 'leaf', version: '1.0.0' },
      'node_modules/parent/node_modules/@fixture/alias': {
        name: '@fixture/leaf',
        version: '1.0.0',
      },
      'node_modules/parent/node_modules/leaf': { version: '1.0.0' },
      'node_modules/@fixture/leaf': { version: '1.0.0' },
      'node_modules/msal': { name: '@azure/msal-node', version: '1.1.0-beta.0' },
      'node_modules/prerelease/node_modules/leaf': { version: '1.1.0-beta.0' },
      'node_modules/patched': { name: 'leaf', version: '2.0.0' },
      'node_modules/leaf': { name: 'replacement', version: '1.0.0' },
    };
    const checks = collectLockfileReleaseChecks({ packages }, affected);
    expect(
      checks
        .filter((check) => check.affected)
        .map((check) => check.id)
        .sort(),
    ).toEqual([
      'node_modules/@fixture/leaf@1.0.0',
      'node_modules/alias@1.0.0',
      'node_modules/msal@1.1.0-beta.0',
      'node_modules/parent/node_modules/@fixture/alias@1.0.0',
      'node_modules/parent/node_modules/leaf@1.0.0',
    ]);
  });

  it('keeps declared ranges from resolving known-bad releases', () => {
    // Published consumers resolve these ranges, not this repository's lockfile.
    const violations = [
      'package.json',
      'site/package.json',
      'src/app/package.json',
      'code-scan-action/package.json',
      'examples/provider-http/auth-signature/package.json',
      'examples/provider-http/auth-signature-jks/package.json',
      'examples/provider-http/auth-signature-pfx/package.json',
    ].flatMap((manifestPath) => {
      const manifest = readPackageJson<PackageManifest>(manifestPath);
      const profiles = [{ name: manifestPath, manifest }];
      if (manifestPath === 'package.json') {
        // Docker deletes devDependencies before installing and rebuilding production packages.
        const productionManifest = { ...manifest };
        delete productionManifest.devDependencies;
        profiles.push({ name: 'Docker production manifest', manifest: productionManifest });
      }
      return profiles.flatMap(({ name, manifest: profile }) =>
        findKnownBadRanges(profile, KNOWN_BAD_RELEASES).map((violation) => `${name}: ${violation}`),
      );
    });

    expect(violations).toEqual([]);
  });

  it('checks the target of npm aliases in every installed dependency group', () => {
    const manifest = {
      dependencies: {
        alias: 'NPM:leaf@^1.0.0',
        leaf: 'npm:replacement@1.0.0',
        unrestricted: 'npm:@fixture/leaf',
      },
      devDependencies: {
        '@fixture/leaf': 'NpM:@fixture/leaf@~1.0.0',
        emptyRange: 'npm:leaf@',
      },
      optionalDependencies: {
        msal: 'npm:@azure/msal-node@1.0.0-beta.0 <2 || ^2.0.0',
        patchedMsal: 'npm:@azure/msal-node@2.x',
        patchedLeaf: 'npm:leaf@^2.0.0',
      },
    };
    expect(findKnownBadRanges(manifest, affected).sort()).toEqual([
      '@azure/msal-node@1.0.0-beta.0 <2 || ^2.0.0',
      '@fixture/leaf@*',
      '@fixture/leaf@~1.0.0',
      'leaf@*',
      'leaf@^1.0.0',
    ]);
  });

  it('checks explicit and implicit replacements in nested overrides', () => {
    const overrides = {
      leaf: '1.0.0',
      'leaf@3': '1.1.0',
      parent: {
        child: { leaf: '1.2.0' },
        '@fixture/leaf@2': { '.': '1.3.0' },
        '@fixture/leaf@1.4.0': { child: '2.0.0' },
        alias: { '.': 'npm:@fixture/leaf@1.5.0' },
      },
    };
    expect(findKnownBadRanges({ overrides }, affected).sort()).toEqual([
      '@fixture/leaf@1.3.0',
      '@fixture/leaf@1.4.0',
      '@fixture/leaf@1.5.0',
      'leaf@1.0.0',
      'leaf@1.1.0',
      'leaf@1.2.0',
    ]);
  });

  it('ignores unchanged ranges and safe replacements for affected selectors', () => {
    const overrides = {
      'leaf@1': { '.': '2.0.0' },
      'leaf@2': { child: '1' },
      leaf: { child: '1' },
      'leaf@*': { child: '1' },
      'leaf@1.1': 'npm:replacement@1',
      local: { leaf: 'file:../leaf' },
    };
    expect(findKnownBadRanges({ overrides }, affected)).toEqual([]);
  });

  it('resolves override references against the direct dependency groups', () => {
    const manifest = {
      dependencies: { prod: '1.1' },
      devDependencies: { dev: '1.2' },
      optionalDependencies: { optional: '1.3' },
      peerDependencies: { '@fixture/peer': 'npm:@fixture/leaf@1.4' },
      overrides: {
        leaf: '$prod',
        parent: { leaf: { '.': '$dev' } },
        'leaf@2': '$optional',
        replacement: '$@fixture/peer',
      },
    };
    expect(findKnownBadRanges(manifest, affected).sort()).toEqual([
      '@fixture/leaf@1.4',
      'leaf@1.1',
      'leaf@1.2',
      'leaf@1.3',
    ]);
  });

  it('reports unresolved override references instead of skipping their ranges', () => {
    expect(() =>
      findKnownBadRanges(
        { overrides: { 'fixture-parent': { 'fixture-leaf': '$missing' } } },
        new Map([['fixture-leaf', '<2.0.0']]),
      ),
    ).toThrow('Unable to resolve override reference $missing');
  });

  it('keeps the Docker runtime on the patched Node release', () => {
    const expectedVersion = fs.readFileSync(path.join(process.cwd(), '.nvmrc'), 'utf8').trim();
    const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');
    const baseImageVersion = dockerfile.match(/^FROM node:([\d.]+)-alpine\b/m)?.[1];

    expect(baseImageVersion).toBeDefined();

    if (minVersion(baseImageVersion!)!.compare(expectedVersion) < 0) {
      const alpineNodeVersion = dockerfile.match(/apk add[^\n]*['"]nodejs>=([\d.]+)['"]/)?.[1];

      expect(alpineNodeVersion).toBeDefined();
      expect(minVersion(alpineNodeVersion!)!.compare(expectedVersion)).toBeGreaterThanOrEqual(0);
      expect(dockerfile).toMatch(/apk add[^\n]*['"]nodejs>=[\d.]+['"][^\n]*icu-data-full/);
      expect(dockerfile).toMatch(/ln -sf \/usr\/bin\/node \/usr\/local\/bin\/node/);
    }
  });

  it('builds the image and dev container one step at a time', () => {
    // The environment option only applies while the build script uses concurrently.
    const { scripts } = readPackageJson<{ scripts: Record<string, string> }>('package.json');
    expect(scripts.build).toMatch(/^concurrently /);

    const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^RUN CONCURRENTLY_MAX_PROCESSES=1 npm run build$/m);

    const devcontainer = readPackageJson<{ postCreateCommand: string }>(
      '.devcontainer/devcontainer.json',
    );
    expect(devcontainer.postCreateCommand).toContain('CONCURRENTLY_MAX_PROCESSES=1 npm run build');
  });

  it('blocks dependency install scripts in the Docker build', () => {
    const commands = dockerNpmCommands(fs.readFileSync('Dockerfile', 'utf8'));
    expect(commands.some(([command]) => command === 'ci')).toBe(true);
    expect(commands.some(([command]) => command === 'rebuild')).toBe(true);
    expect(rejectedDockerCommands(commands)).toEqual([]);
  });

  it('rejects script-enabled installs and rebuilds beyond the reviewed directory', () => {
    const rejected = [
      'npm ci',
      'npm ci --ignore-scripts --no-ignore-scripts',
      'npm ci --ignore-scripts=false',
      'npm rebuild esbuild',
      'npm rebuild ./node_modules/*',
      'npm --silent install',
    ];
    const commands = dockerNpmCommands(
      [
        'RUN npm ci --no-ignore-scripts --ignore-scripts',
        'npm rebuild ./node_modules/esbuild',
        ...rejected,
      ].join(' && '),
    );
    expect(rejectedDockerCommands(commands)).toEqual(rejected);
  });

  it('finds npm invocations embedded in paths, quotes, substitutions and heredocs', () => {
    const commands = dockerNpmCommands(
      [
        'RUN <<EOF',
        String.raw`/usr/bin/n\pm run build | n'p'm "ci" & (n""pm rebuild esbuild)`,
        'echo "$(npm ci)" && npm run build `npm pkg delete dependencies`',
        'EOF',
      ].join('\n'),
    );
    expect(commands.map(([name]) => name)).toEqual(['run', 'ci', 'rebuild', 'ci', 'run', 'pkg']);
    for (const line of [
      'RUN npm${IFS}ci',
      'RUN ["npm", "ci"]',
      'RUN node /usr/lib/node_modules/npm/bin/npm-cli.js ci',
    ]) {
      expect(dockerNpmCommands(line).length, line).toBeGreaterThan(0);
    }
  });

  it('declares static runtime imports as required for installs that omit optional packages', () => {
    for (const dependency of [
      '@anthropic-ai/sdk',
      '@apidevtools/json-schema-ref-parser',
      '@hono/node-server',
      'compression',
      'parse5',
      'protobufjs',
      'undici',
      'ws',
    ]) {
      expect(packageJson.dependencies, dependency).toHaveProperty(dependency);
      expect(packageJson.optionalDependencies, dependency).not.toHaveProperty(dependency);
    }
  });

  it('lets consumers omit separately installed features', () => {
    const sitePackageJson = readPackageJson<PackageManifest>('site/package.json');
    const packageLock =
      readPackageJson<PackageLockManifest<{ optional?: boolean; devOptional?: boolean }>>(
        'package-lock.json',
      );
    for (const dependency of [
      '@azure/msal-node',
      '@modelcontextprotocol/sdk',
      '@opencode-ai/sdk',
      'hono',
      'read-excel-file',
      'sharp',
    ]) {
      expect(packageJson.optionalDependencies, dependency).toHaveProperty(dependency);
      expect(packageJson.dependencies, dependency).not.toHaveProperty(dependency);
    }

    // SharePoint imports MSAL by this name. Publish one stable registry pin, caret, or tilde.
    const msal = '@azure/msal-node';
    expect(packageJson.optionalDependencies?.[msal]).toMatch(/^[~^]?\d+\.\d+\.\d+$/);
    for (const extra of [
      packageJson.devDependencies,
      packageJson.peerDependencies,
      (packageJson as PackageManifest).acceptDependencies,
    ]) {
      expect(extra ?? {}).not.toHaveProperty(msal);
    }

    expect(packageJson.devDependencies).not.toHaveProperty('sharp');
    expect(sitePackageJson.optionalDependencies).toHaveProperty('sharp');
    expect(sitePackageJson.dependencies).not.toHaveProperty('sharp');
    expect(sitePackageJson.devDependencies).not.toHaveProperty('sharp');

    const sdk = packageLock.packages['node_modules/@opencode-ai/sdk'];
    expect(sdk?.optional || sdk?.devOptional).toBe(true);
  });

  it('does not import jsdom from root src/', () => {
    // Guards against re-introducing jsdom into the CLI startup graph, which
    // previously broke `npx promptfoo` on Node 24 via ERR_REQUIRE_ASYNC_MODULE.
    // The src/app workspace is excluded because it legitimately uses jsdom
    // as a browser test environment.
    const offenders = sourceFiles('src').filter((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return (
        source.includes('jsdom') &&
        extractModuleReferences(source, file).some(
          ({ kind, specifier }) =>
            (kind === 'value' || kind === 'deferred') &&
            (specifier === 'jsdom' || specifier?.startsWith('jsdom/')),
        )
      );
    });

    expect(packageJson.dependencies).not.toHaveProperty('jsdom');
    expect(offenders).toEqual([]);
  });
});
