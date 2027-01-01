import fs from 'node:fs';
import path from 'node:path';

import { load } from 'js-yaml';
import { intersects, minVersion, satisfies, validRange } from 'semver';
import { describe, expect, it } from 'vitest';
import packageJson from '../package.json';
import { extractModuleReferences, extractModuleSpecifiers } from '../scripts/architectureUtils';

type PackageManifest = {
  scripts?: Record<string, string>;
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

// Review the npm script definitions used by the Docker build, including implicit hooks.
// A script change must be reviewed here too, rather than silently permitting new install commands.
const DOCKER_BUILD_SCRIPTS: Record<string, Record<string, string | undefined>> = {
  'package.json': {
    prebuild: undefined,
    build: `concurrently -g --kill-others-on-fail "npm run tsc" "NODE_OPTIONS='--max-old-space-size=8192' tsdown" "npm run build:app"`,
    postbuild: 'tsx scripts/postbuild.ts',
    pretsc: undefined,
    tsc: 'tsc --noEmit',
    posttsc: undefined,
    'prebuild:app': undefined,
    'build:app': 'npm run build --prefix src/app',
    'postbuild:app': undefined,
  },
  'src/app/package.json': {
    prebuild: undefined,
    build: 'tsc -b && vite build',
    postbuild: undefined,
  },
};

// Compare complete, ordered instructions. Parsing npm or shell fragments here
// would miss alternate executables, quoting, and commands moved between stages.
const DOCKER_STEPS = [
  'RUN apk upgrade --no-cache',
  'RUN addgroup -S promptfoo && adduser -S promptfoo -G promptfoo',
  'RUN apk add --no-cache "python3${PYTHON_VERSION:+~=${PYTHON_VERSION}}" py3-pip && ln -sf python3 /usr/bin/python',
  'FROM base AS builder',
  'RUN apk add --no-cache libc6-compat',
  'WORKDIR /app',
  'RUN --mount=type=cache,target=/root/.npm npm ci --install-links --include=peer --ignore-scripts && npm rebuild ./node_modules/esbuild',
  'WORKDIR /app',
  'RUN npm run build && chmod -R go+rX,go-w package.json dist vendor/rimraf-compat',
  'FROM base AS production-deps',
  'WORKDIR /app',
  'RUN --mount=type=cache,target=/root/.npm npm pkg delete devDependencies peerDependenciesMeta.ai peerDependenciesMeta.natural peerDependenciesMeta.node-sql-parser peerDependenciesMeta.pdf-parse peerDependenciesMeta.sharp && npm ci --omit=dev --workspaces=false --install-links --include=peer --ignore-scripts && npm rebuild ./node_modules/esbuild',
  'FROM base AS runtime-base',
  'RUN case "$INCLUDE_NPM" in false) rm -rf /usr/local/lib/node_modules /usr/local/bin/np[mx] ;; true) ;; *) echo "INCLUDE_NPM must be true or false" >&2; exit 1 ;; esac && rm -rf /root/.npm /usr/local/lib/node_modules/corepack /usr/local/bin/corepack /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg',
  'FROM scratch AS server',
  'WORKDIR /app',
  'RUN ln -s /app /app/node_modules/promptfoo && ln -s /app/dist/src/entrypoint.js /usr/local/bin/promptfoo && ln -s /app/dist/src/entrypoint.js /usr/local/bin/pf && mkdir -p /home/promptfoo/.promptfoo && chown promptfoo:promptfoo /home/promptfoo/.promptfoo',
  'RUN apk upgrade --no-cache',
];

function validateDockerSteps(source: string) {
  // Keep the default frontend and escape character. Reject heredocs so their
  // contents can't masquerade as instructions. A continuation adds no space.
  expect(source).not.toMatch(/^\s*#\s*(syntax|escape)\s*=|<</im);
  const lines = source
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
    .join('\n')
    .replace(/[ \t]+\\\n[ \t]*/g, ' ')
    .split('\n')
    .map((line) => line.trim());
  expect(lines.shift()).toMatch(/^FROM node:[\d.]+-alpine@sha256:[\da-f]{64} AS base$/);
  const steps = lines.filter((line) => {
    expect(line.endsWith('\\')).toBe(false);
    // COPY inputs, environment, executable source and image provenance still
    // need ordinary review. Unknown instructions (including SHELL) fail closed.
    return !/^(ARG|ENV|COPY|ENTRYPOINT|USER|EXPOSE|HEALTHCHECK|CMD) /.test(line);
  });
  expect(steps).toEqual(DOCKER_STEPS);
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
  // GHSA-2qhq-466j-6xf6, GHSA-2vv2-chgx-hvvc, GHSA-9p9w-j23h-x3px,
  // GHSA-fc93-c74h-77mv, GHSA-v2xw-v38h-4hcm, GHSA-v58w-qm4h-mqpq,
  // GHSA-v7w6-2782-mvq5, and GHSA-vpwj-rpc9-pr89 are fixed in 2.1.13.
  ['@hono/node-server', '<2.1.13'],
  ['@isaacs/nonrecursive-glob-match', '<1.1.4'], // GHSA-5r2g-5pfx-4x5m
  ['@modelcontextprotocol/sdk', '<1.32.0'], // GHSA-6prh-2h8m-c8cw
  // GHSA-p9cv-8g75-4xcg, GHSA-7m4x-rv66-mxhh, GHSA-rq2p-q7c4-6g27.
  // GHSA-rq2p-q7c4-6g27 marks 2.4.0 fixed; upstream release v2.6.0 adds Windows
  // listing checks in filesystem 2.4.1. Transient swap-and-restore races remain.
  // 2.4.2 fixes GHSA-74fx-4rhc-wgcp, GHSA-v9mf-5f74-gfqh, GHSA-wvx6-97c6-mr3g,
  // and GHSA-6ffx-f875-85xq. Version 2.4.3 completes the GHSA-xchx-7969-4mm4 fix.
  // 2.5.0 fixes quadratic head and tail reads (GHSA-rppc-7pwm-qf4p).
  ['@modelcontextprotocol/server-filesystem', '<2.5.0 || >=2025.1.14 <=2026.8.31'],
  ['@simple-git/argv-parser', '<2.0.1'], // GHSA-v5rq-49vh-5v5c; upstream fixes VISUAL in 2.0.1
  ['basic-ftp', '<=6.2.3'], // GHSA-c475-qrg2-pj4r, GHSA-5pm8-86m8-9m6r, GHSA-r4jh-29pc-gfqr
  ['body-parser', '<1.20.9 || >=2.0.0 <2.4.0'], // GHSA-27r3-jxmh-p828
  ['cache-manager', '7.2.10'], // Shai-Hulud compromise (#10301)
  ['cacheable-request', '13.0.20'], // Shai-Hulud compromise (#10301)
  ['cross-spawn', '>=7.0.0 <7.1.1'], // GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f
  ['csv-parse', '<7.0.2'], // GHSA-8cw4-87c7-c6xx
  // GHSA-c6gr-qvv4-5v3f, GHSA-mrv2-3pqr-j5jr, GHSA-cg2g-xh64-v4q7, GHSA-hrxw-jjj6-2g2j.
  ['dompurify', '<3.5.2'], // 3.5.2 fixes SAFE_FOR_TEMPLATES bypass via table captions.
  ['drizzle-orm', '<0.45.2 || >=1.0.0-beta.2 <1.0.0-beta.20'], // GHSA-gpj5-g38j-94v9
  // GHSA-hmqc-2jxx-4392, GHSA-mc5p-3gj7-h877, GHSA-2h47-xrv3-xpjm.
  ['es-toolkit', '>=1.19.0 <1.53.1'],
  ['express-rate-limit', '>=8.0.0 <8.0.2 || 8.1.0 || >=8.2.0 <8.2.2'], // GHSA-46wh-pxpv-q5gq
  ['extract-zip', '<=2.0.1'], // GHSA-jmr9-qjv8-65gv, GHSA-7pqw-9j4j-h8q3
  ['fast-uri', '<2.4.8 || >=3.0.0 <3.1.9 || >=4.0.0 <4.2.3'], // GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr, GHSA-xhq7-xmqj-769h, GHSA-333x-w4r6-6crp
  ['fast-xml-builder', '<=1.3.1'], // GHSA-g62r-xqpr-7fwx, GHSA-h3p6-m7c4-2ccm; depth and enabled sanitizer fixes.
  ['fast-xml-parser', '<=5.12.0'], // GHSA-7cfw-w2rf-f3jc; XML validator fixes.
  // GHSA-c6wh-w8c3-cv3g, GHSA-qxr8-q827-836c, GHSA-g3hv-75wg-m249, GHSA-hp5p-9wvv-f553.
  // Include the ignore-root fixes in 14.0.9 and 15.0.3.
  ['glob', '<14.0.9 || >=15.0.0 <15.0.3'],
  ['image-size', '>=0.6.3 <=2.0.2'], // GHSA-5p2g-fcmc-qvqq, GHSA-w3rx-r6r6-pgpr
  // Also covers GHSA-hxh3-vqpv-xpqv and GHSA-5r4p-p66f-jhc7.
  // GHSA-4m76-xfj5-7975, GHSA-46wx-v44x-9hh2, GHSA-h7mg-cq63-vhpq,
  // GHSA-4h7h-rv7c-7m2v, GHSA-3gg2-335m-rxc6.
  // GHSA-92p4-j3wq-jmqx, GHSA-39q9-qp46-w8xg, GHSA-h25j-2p75-qj33, GHSA-74fm-fwc7-3fwp.
  // Hono 4.13.23 fixes reserved methods, constrained alternatives, and scheme-less paths.
  // GHSA-fchq-xxfc-3c5m fixes Host validation in the AWS Lambda and Lambda@Edge adapters.
  ['hono', '<4.13.26'],
  ['http-proxy-middleware', '>=2.0.9 <=2.0.10'], // GHSA-vp89-2qrg-8fwc; bounded body-helper range.
  ['ibm-cloud-sdk-core', '5.6.3'], // Escaped quotes expose JSON secret suffixes in debug logs (#11472)
  ['joi', '>=17.1.1 <17.13.9'], // GHSA-4528-x5fx-h6hg
  ['js-yaml', '<3.15.2 || >=4.0.0 <4.3.2 || >=5.0.0 <5.4.1'], // #10356, GHSA-2883-xcg3-v3hh, GHSA-r3ph-w7gj-g6xm
  ['keyv', '6.0.0'], // Shai-Hulud compromise (#10301)
  // GHSA-cf2h-pxjq-68xw, GHSA-hqmv-qgp3-jx75, GHSA-3924-r96c-gp9w,
  // GHSA-2mvf-44v5-7m6v, GHSA-49wm-jrhm-7jr8, GHSA-x3pc-7mcg-p4r2,
  // GHSA-p9q2-3w37-w9wr.
  ['minimatch', '>=11.0.0 <11.0.25'],
  ['mongodb', '<7.9.1'], // CVE-2026-129929, CVE-2026-129930; includes GHSA-c5cf-gf4q-92vj.
  ['mongoose', '>=9.0.0 <9.13.5'], // GHSA-5cx5-32j5-vrmm
  ['parse5', '>=8.0.0 <8.1.1'], // Parser and serializer security fixes released in 8.1.1.
  ['postcss-selector-parser', '<6.1.6 || >=7.0.0 <7.1.8'], // GHSA-rj75-hqrm-r3gf, GHSA-67xj-gfww-g738
  ['react-router', '>=7.0.0 <7.18.5 || >=8.0.0 <8.5.1'], // GHSA-2rq8-3rm6-2w8f, GHSA-qhgm-jj2j-75wj
  ['serialize-javascript', '<7.1.3'], // GHSA-gfhx-hw2g-v5hg, GHSA-m5mm-p8h7-m29v
  ['sharp', '<0.35.5'], // GHSA-wq5f-xc86-pv6w (bundled librsvg)
  ['simple-git', '<=3.36.0'], // GHSA-858h-whjf-mvg5
  ['smol-toml', '<=1.8.0'], // GHSA-r4xh-jqrq-34v2
  [
    'storybook',
    '>=8.0.0 <8.6.19 || >=9.0.0 <9.1.21 || >=10.0.0 <10.6.2 || >=11.0.0-alpha.0 <11.0.0-alpha.6',
  ], // GHSA-f2ph-cmg5-wxc8
  ['tar', '<8.2.2'], // GHSA-q375-c72j-q2hj, GHSA-h4px-73qx-fmc4 and earlier advisories
  ['terser', '5.51.2'], // GHSA-6jpm-p5cq-9q44; inspected affected release, not the contradictory patched range.
  ['tinypool', '<2.1.2'], // GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr
  // GHSA-mqg3-3v4r-cm32, GHSA-7xg3-fphp-28hg, GHSA-5rm8-gv32-r954,
  // GHSA-9v6h-8rgp-m69f, GHSA-3g9m-rv3r-w5w2, GHSA-r4pc-4jcp-7pqc, GHSA-3xpg-4rpp-hhhm.
  ['undici', '<7.30.2 || >=8.0.0 <8.12.4'],
  ['uuid', '<11.1.1'], // GHSA-w5hq-g745-h8pq
  [
    'vite',
    '>=4.0.0 <6.4.6 || >=7.0.0 <7.3.8 || >=8.0.0 <8.1.7 || >=8.2.0 <8.2.5 || >=8.3.0 <8.3.7',
  ], // GHSA-p4f5-76q4-ffq7
  ['websocket-driver', '<0.8.3'], // GHSA-c4gv-fww2-jp3r and earlier WebSocket parsing advisories
  // GHSA-96hv-2xvq-fx4p, GHSA-37g9-w4hg-h9qr, GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr.
  // GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525.
  ['ws', '<5.2.10 || >=6.0.0 <6.2.9 || >=7.0.0 <7.5.16 || >=8.0.0 <8.23.4'],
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

  describe('Dependabot', () => {
    const { updates } = load(fs.readFileSync('.github/dependabot.yml', 'utf8')) as {
      updates: Array<{
        'package-ecosystem': string;
        directory?: string;
        directories?: string[];
        cooldown?: { 'default-days': number };
        schedule: { interval: string };
        ignore?: Array<{ 'dependency-name': string }>;
        allow?: Array<{ 'dependency-name': string }>;
      }>;
    };

    function updateFor(ecosystem: string, directory: string) {
      const matches = updates.filter(
        (update) =>
          update['package-ecosystem'] === ecosystem &&
          (update.directory === directory ||
            update.directories?.some((pattern) => path.posix.matchesGlob(directory, pattern))),
      );
      expect(matches, `${ecosystem} in ${directory}`).toHaveLength(1);
      return matches[0];
    }

    it.each([
      ['npm', '/'],
      ['npm', '/code-scan-action'],
      ['gomod', '/src/golang'],
      ['pip', '/scripts'],
    ])('waits ten days for %s releases in %s', (ecosystem, directory) => {
      expect(updateFor(ecosystem, directory).cooldown).toEqual({ 'default-days': 10 });
    });

    it.each([
      ['npm', '/examples/config-websockets/basic/test-server'],
      ['gomod', '/examples/provider-golang'],
      ['pip', '/examples/integration-opentelemetry/python'],
      ['pip', '/examples/redteam-api-top-10'],
    ])('checks %s examples in %s monthly after the cooldown', (ecosystem, directory) => {
      const update = updateFor(ecosystem, directory);
      expect(update.schedule.interval).toBe('monthly');
      expect(update.cooldown).toEqual({ 'default-days': 10 });
    });

    it('leaves the standalone Agents examples on the SDK used by the published CLI', () => {
      for (const example of ['openai-agents-basic', 'openai-agents-advanced']) {
        expect(updateFor('npm', `/examples/${example}`).ignore).toContainEqual({
          'dependency-name': '@openai/agents',
        });
      }
      expect(updateFor('npm', '/').ignore).not.toContainEqual({
        'dependency-name': '@openai/agents',
      });
    });

    it('only proposes ModelAudit updates for the schema generator', () => {
      expect(updateFor('pip', '/scripts').allow).toEqual([{ 'dependency-name': 'modelaudit' }]);
    });
  });

  it('packs the local browser cleanup dependency when regenerating the lockfile', () => {
    expect(fs.readFileSync('.npmrc', 'utf8')).toMatch(/^install-links=true$/m);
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
      'examples/config-websockets/basic/test-server/package.json',
      'examples/config-websockets/streaming/server/package.json',
      'examples/openai-agents-basic/package.json',
      'examples/openai-agents-advanced/package.json',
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

  const dockerfile = fs.readFileSync('Dockerfile', 'utf8');

  it('runs only reviewed Docker build steps, in their reviewed stages', () => {
    validateDockerSteps(dockerfile);
  });

  it.each(Object.entries(DOCKER_BUILD_SCRIPTS))(
    'reviews build scripts and lifecycle hooks in %s',
    (file, expected) => {
      const scripts = readPackageJson<PackageManifest>(file).scripts;
      for (const [name, definition] of Object.entries(expected)) {
        expect(scripts?.[name], name).toBe(definition);
      }
    },
  );

  it.each([
    ['FROM node:', '# syntax=example.invalid/custom:1\nFROM node:'],
    ['FROM node:', '# escape=`\nFROM node:'],
    ['--include=peer --ignore-scripts', '--include=peer\\\n--ignore-scripts'],
    ['WORKDIR /app', 'WORKDIR /app/site'],
    ['FROM base AS builder', 'FROM base AS production-deps'],
    ['RUN npm run build', 'COPY <<END /tmp/data\nRUN npm run build'],
    ['RUN npm run build', 'RUN npm run build && npx fixture-package'],
  ])('rejects replacing %s with %s', (from, to) => {
    expect(() => validateDockerSteps(dockerfile.replace(from, to))).toThrow();
  });

  it('rejects missing or repeated install steps', () => {
    const source = dockerfile.replace(/[ \t]+\\\r?\n[ \t]*/g, ' ');
    for (const command of DOCKER_STEPS.filter((step) => step.includes('npm ci'))) {
      expect(() => validateDockerSteps(source.replace(command, ''))).toThrow();
      expect(() =>
        validateDockerSteps(source.replace(command, `${command}\n${command}`)),
      ).toThrow();
    }
  });

  it.each([
    'SHELL ["/bin/sh", "-c"]',
    'ONBUILD RUN npm ci',
    'RUN /usr/local/bin/n[p]m ci',
    "RUN node '--title=)' --run unreviewed-script",
    "RUN npm ci --ignore-scripts '--omit=dev)' --ignore-scripts=false",
    'RUN ./node_modules/.bin/tsdown',
    'RUN npx fixture-package',
    String.raw`RUN n\px fixture-package`,
    `RUN n'p'x fixture-package`,
    'RUN /usr/local/bin/npx fixture-package',
    'RUN node /usr/local/lib/node_modules/npm/bin/npx-cli.js fixture-package',
    'RUN ["npx", "fixture-package"]',
    'RUN <<EOF\nnpx fixture-package\nEOF',
    'RUN pnpm dlx fixture-package',
    'RUN pnpx fixture-package',
    'RUN yarn dlx fixture-package',
    'RUN yarnpkg add fixture-package',
    'RUN bun install',
    'RUN bunx fixture-package',
    'RUN corepack pnpm install',
    'RUN node --run unreviewed-script',
    'RUN node --run=unreviewed-script',
    'RUN /usr/local/bin/node --no-warnings --run unreviewed-script',
    'RUN ["node","--run","unreviewed-script"]',
    'RUN n${UNSET}pm ci',
    'RUN n${UNSET}px fixture-package',
    'RUN env n${UNSET}px fixture-package',
    'RUN ${COMMAND} fixture-package',
    'RUN `printf fixture-command`',
    'RUN python3${PYTHON_VERSION:+~=${PYTHON_VERSION}}',
    'RUN echo python3${PYTHON_VERSION:+~=${PYTHON_VERSION}}',
    'RUN <<EOF\nn${UNSET}pm ci\nEOF',
    'RUN npm exec fixture-package',
    'RUN npm run unreviewed-script',
    'RUN npm run build --prefix site',
    'RUN npm run build --workspaces',
    'RUN npm pkg delete dependencies',
    'RUN npm pkg delete optionalDependencies',
    'RUN npm ci',
    String.raw`RUN n\pm ci`,
    `RUN n'p'm ci`,
    'RUN n""pm rebuild esbuild',
    'RUN (npm ci)',
    'RUN (npm rebuild esbuild)',
    'RUN /usr/bin/npm ci',
    'RUN "npm" ci',
    'RUN npm --silent ci',
    'RUN npm "ci"',
    'RUN npm --prefix /app ci',
    'RUN npm --silent rebuild esbuild',
    'RUN npm ci --ignore-scripts=false',
    'RUN npm ci --ignore-scripts --no-ignore-scripts',
    'RUN npm ci --ignore-scripts false',
    'RUN npm ci --ignore-scripts --ignore-scripts false',
    'RUN npm ci --ignore-scripts --foreground-scripts',
    'RUN npm rebuild esbuild',
    'RUN npm rebuild ./node_modules/*',
    // Every shell and Dockerfile form that still executes npm.
    'RUN npm ci --ignore-scripts & npm rebuild ./node_modules/evil',
    'RUN npm run build | npm ci',
    'RUN npm run build $(npm ci)',
    'RUN npm run build `npm ci`',
    'RUN npm${IFS}ci',
    'RUN ["npm", "ci"]',
    'RUN node /usr/local/lib/node_modules/npm/bin/npm-cli.js ci',
    'RUN <<EOF\nnpm ci\nEOF',
  ])('rejects additional Docker commands: %s', (command) => {
    expect(() => validateDockerSteps(`${dockerfile}\n${command}`)).toThrow();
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
    for (const dependency of [
      '@azure/msal-node',
      '@modelcontextprotocol/sdk',
      'hono',
      'read-excel-file',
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

    expect(packageJson.dependencies).not.toHaveProperty('sharp');
    expect(packageJson.optionalDependencies).not.toHaveProperty('sharp');
    expect(packageJson.peerDependencies.sharp).toBe('*');
    expect(packageJson.peerDependenciesMeta.sharp.optional).toBe(true);
    expect(sitePackageJson.optionalDependencies).toHaveProperty('sharp');
    expect(sitePackageJson.dependencies).not.toHaveProperty('sharp');
    expect(sitePackageJson.devDependencies).not.toHaveProperty('sharp');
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
