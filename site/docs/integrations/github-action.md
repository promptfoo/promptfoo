---
sidebar_label: GitHub Actions
description: Run Promptfoo from a protected GitHub Actions workflow with pinned versions, scoped credentials, explicit sharing and cache settings, and a pass threshold.
---

# Testing Prompts with GitHub Actions

The [Promptfoo GitHub Action](https://github.com/promptfoo/promptfoo-action/) runs an eval for configured prompts, or for prompt files matched among changed files. It can post aggregate counts and a shared report link to a pull request. It does not run a separate baseline eval automatically; configure one yourself if you need a before-and-after comparison.

Use a protected, trusted workflow for any job with provider credentials. A Promptfoo config can load executable providers, assertions, or test files. Do not evaluate an untrusted pull request head with secrets, and do not use `pull_request_target` to check out and run untrusted pull request code.

## Using the GitHub Action

This manually triggered example runs only from `main` and uses a protected `prompt-evals` environment. Configure that environment's branch restrictions and approval rules first. The action and supporting actions are pinned to specific repository commits; `promptfoo-version` pins the npm version the action runs.

```yaml title=".github/workflows/prompt-eval.yml"
name: Prompt eval
on:
  workflow_dispatch:
jobs:
  evaluate:
    if: github.ref == 'refs/heads/main'
    environment: prompt-evals
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          fetch-depth: 2
      - uses: actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e
        with:
          node-version: '24'
      - name: Run trusted prompt eval
        uses: promptfoo/promptfoo-action@7a803f75b471aa698bb80dcf646d60361cda2a81
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
          config: prompts/promptfooconfig.yaml
          use-config-prompts: 'true'
          force-run: 'true'
          promptfoo-version: '0.126.0'
          no-share: 'true'
          no-cache: 'true'
          no-table: 'true'
          disable-comment: 'true'
          fail-on-threshold: '100'
```

Review and update the commit and package pins with your normal dependency process. `no-share` disables eval sharing; `no-cache` disables the response cache for this run. Neither setting prevents provider or grader calls, local result storage, workflow summaries, or logs.

## Configuration

The action accepts these inputs, among others:

| Input                | Purpose                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `github-token`       | Required by the action; grant only the permissions needed for the chosen event and comment behavior.    |
| `config`             | Path to a trusted Promptfoo config.                                                                     |
| `prompts`            | Optional glob patterns for changed prompt files.                                                        |
| `use-config-prompts` | Use the prompts declared in the config instead of overriding them with changed files.                   |
| `promptfoo-version`  | npm version to execute; the action otherwise defaults to `latest`.                                      |
| `no-share`           | Explicitly disable sharing, including config-level sharing. Defaults to `false`.                        |
| `no-cache`           | Disable reading and writing the response cache for this eval.                                           |
| `disable-comment`    | Suppress a pull request comment; non-PR workflow summaries are separate.                                |
| `fail-on-threshold`  | Fail when the suite success rate is below the specified percentage; an empty run also fails this check. |

See the [action's input reference](https://github.com/promptfoo/promptfoo-action/blob/7a803f75b471aa698bb80dcf646d60361cda2a81/action.yml) for provider key inputs and other options. If you enable comments or report sharing, review the audience and report contents first. Response caches and saved reports can contain private inputs and outputs.

## How It Works

The action identifies changed files, resolves configured prompts, invokes the selected Promptfoo npm version, and reads the resulting report. For pull request events it can comment with success, failure, and error counts; a viewer link appears only if a report was shared. A threshold check does not prove that the expected assertions ran. Verify planned test and grading coverage separately before treating the job as a release gate.

## For red teaming

Do not automate `redteam run` against an untrusted generated suite in a credentialed workflow. That command generates and immediately loads its output, which can cross an executable configuration boundary. Authorize the target, review generation and grading destinations, inspect generated artifacts without loading them, and create a trusted suite before using `eval --no-share`. Preserve provider and grader errors separately from assertion failures, and check expected nonzero coverage before publishing a summary.
