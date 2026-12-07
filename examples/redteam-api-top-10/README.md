# redteam-api-top-10 (CloudSwag API security demo)

Inspect the fictional CloudSwag store's intentionally vulnerable source. The
default config runs one authored canary through Echo; it does not start the
application, call an API, or test OWASP coverage.
The `npx` setup can contact npm and download the example; the Echo target itself
does not make a hosted request.

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example redteam-api-top-10
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/redteam-api-top-10/promptfooconfig.yaml --no-share --no-write --no-cache
```

## Vulnerable application: held for isolated review

The bundled application is intentionally vulnerable and is separate from the Echo canary. Do not start it, expose it to a network, connect it to a hosted model, or execute generated suites until an isolated drill has been approved. The canary does not establish OWASP coverage or validate any application security control.

## Source inventory

- `app/`: FastAPI application, authentication, chat, mock endpoints, and MCP
  client; Python 3.10+.
- `data/`, including `data/policies/`: fictional store fixtures. They are demonstration
  data, not a real company's policies or service promises.
- `scripts/`: database seeding and local integration helpers.
- `pyproject.toml`: application dependencies. The application uses MCP SDK 2;
  the archived SQLite reference server uses `mcp-server-sqlite==2025.4.25`
  with `mcp>=1.30,<2` in a separate `uvx` environment. The filesystem server
  requires Node.js `^24.15.0 || >=26`; these package tools may contact their registries.

The repository license covers the example software. External packages,
services, and any separately acquired data have their own terms.
