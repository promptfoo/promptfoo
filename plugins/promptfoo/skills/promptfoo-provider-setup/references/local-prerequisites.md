# Local Node.js and Promptfoo prerequisites

Check only what the task needs. Repeat a check if you change projects,
runtimes or machines.

- **Config drafts, result review, or Enterprise MCP alone** — Skip local setup.
  MCP sign-in and team access work independently of the Promptfoo CLI.
- **Bundled OpenAPI helper** — Check `node --version` against the runtime
  guidance below. The helper includes its parser and needs no CLI or npm.
- **Promptfoo CLI** — Check the active runtime, then find the existing CLI.
  Skip installation when both work.

## Verify the runtime

Run `node --version` and, for CLI tasks, `npm --version` separately.
Use a maintained Node.js release that meets the selected Promptfoo version’s
`engines.node` requirement, including patch versions. Read it in the installed
package manifest or run `npm view promptfoo@<version> engines.node` with the
intended version. For the standalone helper, consult the
[installation guide](https://www.promptfoo.dev/docs/installation/) and the
[Node.js release schedule](https://nodejs.org/en/about/previous-releases).

Use the Node.js version the project specifies. In a Promptfoo source checkout, follow the
contributor instructions and `.nvmrc`. With nvm, use
`source ~/.nvm/nvm.sh && nvm use`. If the active version is incompatible,
check for an installed compatible version before installing one. Repair
missing PATH entries or npm with the project's approved setup method.

## Find the CLI

Check the project manifest, lockfile and `npm ls promptfoo --depth=0`
(or your package manager's equivalent). If a declared
dependency is missing, restore it using the lockfile and that package
manager. Inspect dependency errors and keep working versions.

Run the version check in the first row that applies. Avoid bare `npx promptfoo`
and `npx promptfoo@latest` for this check because they can download code.

| Environment                  | Version check                          | Command prefix               |
| ---------------------------- | -------------------------------------- | ---------------------------- |
| Promptfoo source checkout    | `npm run local -- --version`           | `npm run local --`           |
| Installed project dependency | `npm exec --no -- promptfoo --version` | `npm exec --no -- promptfoo` |
| No project dependency        | `promptfoo --version`                  | `promptfoo`                  |

Once verified, use the matching command prefix in place of `npx promptfoo`.
Report versions and unresolved issues. If you can't run the checks, give
the user the commands and ask for their output before claiming verification.

## If Node.js needs installation

> **Enterprise IT** — Check with your IT team for instructions on installing
> Node.js. They may provide an approved installer, software center, version
> manager or registry.

Give numbered steps for the user's OS and shell. Reuse known IT instructions.
If only IT can install software, supply the required version and verification
commands and tell the user which checks still need to run.

1. Use the approved software center or existing version manager. For example,
   with nvm on macOS/Linux use `nvm install --lts` and `nvm use --lts` if
   the latest LTS release meets the project requirements.
2. Without a manager, if self-service is permitted, follow the
   [official Node.js download instructions](https://nodejs.org/en/download).
   On Windows or macOS choose the matching architecture and run the `.msi`
   or `.pkg` with npm and PATH integration. On Linux give the current commands
   for the user's distribution, including shell activation.
3. Open a new terminal and repeat the runtime checks. Continue only when the
   active version is compatible.

## If the CLI is absent

Follow the organization's installation policy. Install only with authorization.
Avoid `sudo`, registry overrides and disabling TLS verification.

1. Run `npm view promptfoo@latest version engines.node --json` against the
   configured registry. Stop on registry errors or incompatible Node.js.
2. For a requested project dependency, use the project's package manager
   (e.g. `npm install --save-dev promptfoo@latest`). Otherwise compare
   `npm config get registry` and `npm config get registry --global` privately
   in the same directory. A global install skips the project's `.npmrc`.
   If the values differ, either check fails, or permissions are insufficient,
   use IT's approved method. If both match and global installation is
   authorized, run `npm install --global promptfoo@latest`.
3. Repeat the appropriate version check above and compare with the registry
   version. Resolve PATH or runtime mismatches before claiming success.
