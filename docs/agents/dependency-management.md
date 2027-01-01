# Dependency Management

## Safe Update Workflow

Use the repository's Node version and npm 11. Review the upstream release, its publication date and any nested copies before updating a package. Follow the ten-day cooldown in [dependabot.yml](../../.github/dependabot.yml) for routine npm, Go and Python upgrades. Security updates bypass the cooldown. A minor version can still change an API or install script.

```bash
npm outdated --workspaces --include-workspace-root
npm outdated --prefix code-scan-action
npm explain cross-spawn   # Example of tracing an installed package
```

Edit only the intended manifest ranges. Regenerate the affected lockfile with lifecycle scripts disabled. For a lockfile-only update within existing ranges, use `npm update <package>` with the same flags.

```bash
npm install --package-lock-only --ignore-scripts --min-release-age=10
npm install --prefix code-scan-action --package-lock-only --ignore-scripts --min-release-age=10
git diff -- package-lock.json code-scan-action/package-lock.json
```

Review registry URLs, integrity hashes, new lifecycle scripts and packages moving between required, development and optional installs. Use the version of the consistency checker pinned by CI.

```bash
npm ci --ignore-scripts
npm run ensure-stats --workspace site
npm ci --prefix code-scan-action --ignore-scripts
npm run build && npm test && npm run lint && npm run format:check
npm --prefix code-scan-action run tsc
npm --prefix code-scan-action run build
```

If a native dependency requires setup, rebuild only its reviewed installation directory. The Dockerfile uses `npm rebuild ./node_modules/esbuild`.

## Critical Rules

1. **Version consistency across workspaces** - All workspaces must use the same version of shared dependencies. CI enforces this via `check-dependency-version-consistency`.

2. **Update examples/** - 20+ package.json files in examples/ are user-facing; keep them current when updating dependencies.

3. **Run `npm audit`** - Use `npm audit` to check for security vulnerabilities across all workspaces, and `npm audit --prefix code-scan-action` for the standalone action package. Do not let `npm audit fix` lockfile drift ride along with an unrelated change; ship audit-driven updates as their own PR.

4. **If updates fail** - Revert the problematic package and keep the current version. Don't force incompatible updates.

5. **Test before committing** - Always run `npm run build && npm test` after updating dependencies.

## Security overrides

An npm consumer does not inherit this repository's lockfile or overrides. Compare the CI packed-consumer inventory and browser inventories with both lockfiles. Verify the actual library used by an affected feature. Record shipped fixes in `KNOWN_BAD_RELEASES` in `test/package-manifests.test.ts`.

Review scoped overrides when their parents change. Docusaurus uses Tinypool for static generation and webpack-dev-server for local development. Test both modes when changing either override. The Agents SDK uses tar's Header and Pax writers in its Docker sandbox. OpenCode's launcher override applies to development installs here. Projects installing that optional peer need their own patched launcher while the SDK pins an older release.

For major upgrades, consult the upstream migration guide and test the changed integration before merging.

## Packages and Workspaces

The site declares Mermaid 13 directly, with the matching root override. It uses `layout: dagre`, `flowchart.curve: basis`, and the `classic`/`classic-dark` themes to retain the existing layout and color families. Set `output.cssVariables: false` in the site options to emit static colors without adding relative-color CSS requirements; the theme rerenders diagrams when the color mode changes. Mermaid renders supported formatting such as `<strong>` and `<br>` as SVG text; avoid unsupported HTML tags in diagram labels. Validate new diagram types against the site's Browserslist targets; current Chromium coverage does not establish support for the full browser range.

Keep `storybook`, the `@storybook/*` framework and addons on the same release. Storybook 10.6.2 also requires `@chromatic-com/storybook` 5.5.1 or later for the hardened highlight API. Development servers restrict remote iframe embedding and messaging by default; built Storybooks remain embeddable.

The root and its npm workspaces share the root lockfile. Check updates in all three locations:

- Root (`/`) - Core library dependencies
- Site (`/site`) - Documentation site (Docusaurus)
- App (`/src/app`) - Web UI (React/Vite)

The code-scan GitHub Action (`/code-scan-action`) is a separate package with its own
`package-lock.json`; it is not a root workspace. Check and update its dependencies
separately, and run its install, typecheck, and build commands above when they change.
Only include its generated `dist/` files when packaging an action release.

## Reviewing Dependabot updates

Dependabot stops automatically rebasing a PR after you push commits to its branch.
Check both lockfiles with npm 11 when they change, since Dependabot can use a
different npm major. Keep the Docusaurus `react-router-config` override on React
Router 5 when updating the app's direct Router dependency.
For a major upgrade, read the upstream changelog and check the affected integration
and docs. Run `npm run local -- eval -c <example>.yaml --no-cache -o output.json`
and inspect the exported results. Add `--env-file .env` if the eval needs credentials
and the file exists.

### Manual updates

- Update `@openai/agents` in `examples/openai-agents-basic` and `examples/openai-agents-advanced` together. Use the range from `npm view promptfoo@latest devDependencies.@openai/agents`. Wait ten days from the first stable CLI release with that range so the examples remain compatible with the published CLI.
- Check the MCP server pins in `examples/redteam-api-top-10/app/mcp_client.py` and `examples/claude-agent-sdk/mcp/promptfooconfig.yaml` monthly. Apply the same ten-day cooldown.
- Review workflow tool and runtime versions separately from action SHAs, including Wrangler and the Syft image. Keep `.nvmrc` aligned with Docker, and update the schema URL in `biome.jsonc` with Biome.
- Check the `latest@sha256` image digest in `helm/chart/promptfoo/values.yaml` weekly. Refresh the npm lockfiles on the 1st and 15th using the release-age and script restrictions above.

## Useful Commands

```bash
# Fix security vulnerabilities in all workspaces
npm run audit:fix

# Check for outdated packages
npm outdated

# See why a package is installed
npm explain <package-name>

# Check for missing and unused dependencies
npm run knip -- --dependencies
```
