# config-stateful-session-management (Stateful session management)

Release retrieval is on hold: `npx promptfoo@latest init --example config-stateful-session-management` fetches the installed CLI version’s Git tag, then falls back to `main`; it does not copy this checkout. The reviewed 0.126.0 release includes a generated suite and a vulnerable server that forwards messages to OpenAI. Do not initialize or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Inspect the stateful-session fixture

This example is on hold as a live red-team workflow. Its original Express server kept conversation history by session ID and forwarded messages to OpenAI; the extension hook created and cleaned up sessions for test cases. A session ID identifies application state, but does not by itself establish authorization or isolation between users.

Do not evaluate the tracked or newly generated red-team YAML as trusted configuration. Review generated content and its execution path before evaluation. Review changes in an isolated environment without credentials. The demo server is intentionally vulnerable and should never be exposed beyond a disposable loopback test environment.

A future runnable version needs an authored synthetic fixture, an explicitly loopback-bound server, verified per-test isolation and cleanup, and a stated model recipient and call budget.

The checked-in default checks one Echo canary. It does not start the server, create a session, call OpenAI, or test session isolation. After installing the repository’s reviewed dependencies, [run the checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/config-stateful-session-management/promptfooconfig.yaml --no-share --no-cache --no-write
```
