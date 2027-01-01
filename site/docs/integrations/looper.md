---
sidebar_label: Looper
description: Run a trusted Promptfoo suite in Looper, enforce its pass-rate threshold, and manage credentials, report artifacts, response cache access, and retention.
---

# Setting up Promptfoo with Looper

Run an eval from a Looper workflow on a pull request or through an explicitly configured manual trigger. The eval's exit status can gate the flow; its report stays in the job workspace unless you choose to publish it.

## Prerequisites

- A working Looper installation with workflow execution enabled
- A build image (or declared tools) that provides **Node.js `^22.22.2 || ^24.15.0 || >=26`** (Node.js 24 LTS recommended) and **jq 1.6+**
- `promptfooconfig.yaml` and your prompt fixtures (`prompts/**/*.json`) committed to the repository

## Create `.looper.yml`

Add the following file to the root of your repo:

```yaml
language: workflow # optional but common

tools:
  nodejs: 24 # Looper provisions Node.js 24 LTS
  jq: 1.7

envs:
  global:
    variables:
      PROMPTFOO_CACHE_PATH: '${HOME}/.promptfoo/cache'

triggers:
  - pr # run on every pull‑request
  - manual: 'Nightly Prompt Tests' # manual button in UI
    call: nightly # invokes the nightly flow below

flows:
  # ---------- default PR flow ----------
  default:
    - (name Install Promptfoo) npm install -g promptfoo

    - >-
      (name Evaluate Prompts) promptfoo eval --no-share
      -c promptfooconfig.yaml --prompts "prompts/**/*.json" -o output.json

  # ---------- manually triggered flow ----------
  nightly:
    - call: default # reuse the logic above
```

The example does not upload `output.json`. Before adding an artifact or S3 upload, verify the destination owner, access policy, and retention settings; reports can contain prompts, variables, and outputs.

### How it works

| Section                 | Purpose                                                             |
| ----------------------- | ------------------------------------------------------------------- |
| `tools`                 | Declares tool versions Looper should provision.                     |
| `envs.global.variables` | Environment variables available to every step.                      |
| `triggers`              | Determines when the workflow runs (`pr`, `manual`, `cron`, etc.).   |
| `flows`                 | Ordered shell commands; execution stops on the first non‑zero exit. |

## Caching Promptfoo results

If your Looper installation supports persistence, use a restricted volume or a reviewed persistence task for the response cache. Cached responses may contain the same sensitive inputs and outputs as the report.

## Setting quality thresholds

By default, `promptfoo eval` requires a 100% pass rate. A lower threshold in a later step cannot help if Looper has already stopped. To accept a pass rate of at least 95%, replace the Evaluate Prompts step above with this one:

```yaml
- >-
  (name Evaluate Prompts) PROMPTFOO_PASS_RATE_THRESHOLD=95 promptfoo eval --no-share
  -c promptfooconfig.yaml --prompts "prompts/**/*.json" -o output.json
```

## Multi‑environment evaluations

Evaluate both staging and production configs and compare failures:

```yaml
flows:
  compare-envs:
    - (name Eval‑prod) |
      promptfoo eval --no-share \
      -c promptfooconfig.prod.yaml \
      --prompts "prompts/**/*.json" \
      -o output-prod.json

    - (name Eval‑staging) |
      promptfoo eval --no-share \
      -c promptfooconfig.staging.yaml \
      --prompts "prompts/**/*.json" \
      -o output-staging.json

    - (name Compare) |
      PROD_FAIL=$(jq '.results.stats.failures' output-prod.json)
      STAGE_FAIL=$(jq '.results.stats.failures' output-staging.json)
      if [ "$STAGE_FAIL" -gt "$PROD_FAIL" ]; then
      echo "⚠️  Staging has more failures than production!"
      fi
```

## Posting evaluation results to GitHub/GitLab

In order to send evaluation results elsewhere, use:

- **GitHub task**
  ```yaml
  - github --add-comment \
    --repository "$CI_REPOSITORY" \
    --issue "$PR_NUMBER" \
    --body "$(cat comment.md)" # set comment as appropriate
  ```
- **cURL** with a Personal Access Token (PAT) against the REST API.

## Troubleshooting

| Problem                  | Remedy                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `npm: command not found` | Add `nodejs:` under `tools` or use an image with Node pre‑installed.                    |
| Cache not restored       | Verify the path and that the `files pull` task succeeds.                                |
| Long‑running jobs        | Split prompt sets into separate flows or raise `timeoutMillis` in the build definition. |
| API rate limits          | Reduce concurrency or add a delay; respect the provider's quota and retry policy.       |

## Best practices

1. **Incremental testing** – feed `looper diff --name-only prompts/` into `promptfoo eval` to test only changed prompts.
2. **Semantic version tags** – tag prompt sets/configs so you can roll back easily.
3. **Secret management** – store API keys in a secret store and inject them as environment variables.
4. **Reusable library flows** – if multiple repos need the same evaluation, host the flow definition in a central repo and `import` it.
