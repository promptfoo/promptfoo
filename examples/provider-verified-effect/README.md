# provider-verified-effect (Independently Verify a Tool Effect)

This example demonstrates why a successful tool receipt is not proof that the requested state change happened. A custom provider writes one task record to a temporary SQLite database, closes the writer, then opens a separate read-only connection to observe it.

## Initialize

```sh
npx promptfoo@latest init --example provider-verified-effect
cd provider-verified-effect
```

## Requirements

- Node.js 22.22.2 or later in the 22.x line, 24.15.0 or later in the 24.x line, or 26+.
- Promptfoo installed in the repository or available through `npx`.

The example uses Node's built-in `node:sqlite`; it does not need model credentials or an additional SQLite package.

## Run it

```sh
npx promptfoo eval -c promptfooconfig.yaml --no-cache
node --test
```

The four evaluation rows demonstrate:

| Case                       | Tool receipt | Independent observation | Expected assertion |
| -------------------------- | ------------ | ----------------------- | ------------------ |
| Verified match             | success      | `closed`                | PASS               |
| Known mismatch             | success      | `open`                  | FAIL (`MISMATCH`)  |
| Missing evidence           | success      | unavailable             | FAIL (`UNKNOWN`)   |
| Commit followed by timeout | timeout      | `closed`                | PASS               |

The last row is intentional: the timeout receipt is retained in `output`, while the independent observation is retained in provider `metadata`. The provider must not return `{ error: ... }` for this simulated post-commit timeout, because Promptfoo treats that as a provider execution error and skips assertions.

## Adapt this to a real tool harness

The sample's provider is a deterministic fixture, not a production tool integration. In a real harness, the observer must read service state independently of model-controlled output, authenticate separately where appropriate, and bind the read to the exact operation and resource being evaluated. Treat an absent, failed, stale, or unbound observation as `UNKNOWN`, never as success.

This assertion answers whether the intended effect was independently observed. It does not certify that the tool reported success. If both properties matter, add a separate assertion for the receipt rather than conflating the receipt with the observed state.
