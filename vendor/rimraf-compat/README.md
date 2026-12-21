# Browser profile cleanup compatibility

This first-party, dependency-free CommonJS package implements the callback cleanup
used by `puppeteer-extra-plugin-user-data-dir@2.4.1`. It uses Node's literal-path
`fs.rm`, preserves symlink targets, and bounds busy-error retries to four with a
100 ms linear delay. It is not the complete rimraf API and does not expand globs.
Promptfoo observes each owned profile's completion before returning from a call.

From an npm project containing Promptfoo, copy the shipped files before enabling
the scoped override:

```sh
node ./node_modules/promptfoo/vendor/rimraf-compat/setup.cjs --project .
npm pkg set --json 'overrides[puppeteer-extra-plugin-user-preferences@2.4.1].puppeteer-extra-plugin-user-data-dir={".":"2.4.1","rimraf":"file:./vendor/rimraf-compat"}'
npm config set install-links true --location=project
npm install 'playwright@^1.63.0' 'playwright-extra@^4.3.6' 'puppeteer-extra-plugin-stealth@^2.11.2'
```

Commit the copied vendor files, project `.npmrc`, manifest and lockfile together.
Fresh `npm ci` and ordinary `npm update` use these maintained inputs. npm 11.21.3
misresolves the relative path for targeted `npm update rimraf`; use ordinary
`npm update` for this graph. The copier refuses differing or extra files and never
rewrites project configuration. Review a new shipped copy explicitly on upgrades.

Published Promptfoo overrides do not apply to consumers. This is an explicit
local-project recipe, not automatic protection for ordinary or global installs.
Existing projects can retain the user-data-dir 2.3.3 override while copying these
files, then change their npm rules and regenerate the lock normally.

For pnpm 11+, run the same copier before adding both scoped overrides to the
project's `pnpm-workspace.yaml`. Preserve its other overrides and install policies:

```yaml
overrides:
  'puppeteer-extra-plugin-user-preferences@2.4.1>puppeteer-extra-plugin-user-data-dir': '2.4.1'
  'puppeteer-extra-plugin-user-data-dir@2.4.1>rimraf': 'file:./vendor/rimraf-compat'
```

Then install the browser peers with `pnpm add` and matching Chromium with
`pnpm exec playwright install chromium`. Existing 2.3.3 projects can copy the files
first, apply both rules, then run `pnpm install --no-frozen-lockfile`. Keep the
vendor directory, workspace policy, manifest and pnpm lock together for relocated
`pnpm install --frozen-lockfile`. The npm `install-links` setting and targeted
`npm update` workaround above are separate from these pnpm commands.

For an existing unprotected 2.4.1 graph, `npm install` can retain registry rimraf
from its lockfile after adding an override. Apply the nested setup above and use
ordinary `npm update` to re-resolve that graph. Do not delete the project's lockfile.
