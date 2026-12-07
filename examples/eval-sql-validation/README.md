# eval-sql-validation (SQL Validation)

Parse a scripted MySQL query and check that its referenced table is allowed. The query is never executed against a database, and a parser check alone does not establish authorization or business correctness.

## Validate the SQL fixture

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example eval-sql-validation` selects a hosted model rather than the scripted parser fixture. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/eval-sql-validation/promptfooconfig.yaml --no-share --no-cache --no-write
```

The one Echo evaluation and SQL assertion run locally; package installation may contact npm. No model or model grader is configured. `database.sql` is an illustrative schema file and is not loaded by this fixture.
