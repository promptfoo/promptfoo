---
sidebar_label: GitLab CI
description: Evaluate trusted Promptfoo suites in GitLab CI, publish approved JUnit reports to merge requests, and restrict credentials, caches, and artifact access.
---

# Setting up Promptfoo with GitLab CI

Add a GitLab CI job that runs an eval and publishes selected JSON and JUnit reports. Keep provider keys in protected variables, and restrict access to reports and response caches.

## Reusable template (shortcut)

If you do not want to copy the job below into every project, include the maintained template and extend one hidden job:

```yaml title=".gitlab-ci.yml"
include:
  - remote: 'https://raw.githubusercontent.com/promptfoo/promptfoo/main/examples/integration-gitlab-ci/promptfoo-eval.yml'

eval-my-prompts:
  extends: .promptfoo-eval
  rules:
    - if: '$CI_COMMIT_BRANCH && $CI_COMMIT_REF_PROTECTED == "true"'
  variables:
    PROMPTFOO_CONFIG: promptfooconfig.yaml
    PROMPTFOO_PASS_RATE_THRESHOLD: '90'
```

The template runs `promptfoo eval`, publishes JUnit and JSON results, caches responses and fails below the pass-rate threshold. The rule limits the job to protected branches. Keep provider keys in protected variables and run only trusted configs with those keys.

See [examples/integration-gitlab-ci](https://github.com/promptfoo/promptfoo/tree/main/examples/integration-gitlab-ci) for every variable. Pin the `include` URL to a commit SHA or tag for reproducible pipelines. The rest of this page explains the same setup step by step, which is useful when you need to customize it.

## Prerequisites

- A GitLab repository
- Your LLM provider's API keys (e.g., OpenAI API key)
- Basic familiarity with GitLab CI/CD configuration

## Configuration Steps

### 1. Create GitLab CI Configuration

Create a `.gitlab-ci.yml` file in your repository root. Here's a basic configuration that installs Promptfoo and runs evaluations:

```yaml
image: node:24

evaluate_prompts:
  script:
    - npm install -g promptfoo
    - promptfoo eval --no-share -c promptfooconfig.yaml --prompts 'prompts/**/*.json' -o output.json -o output.junit.xml
  variables:
    PROMPTFOO_CACHE_PATH: .promptfoo/cache
  cache:
    key: '$CI_COMMIT_REF_SLUG'
    paths:
      - .promptfoo/cache
  artifacts:
    paths:
      - output.json
      - output.junit.xml
    reports:
      junit: output.junit.xml
  rules:
    - changes:
        - prompts/**/*
```

### 2. Set Up Environment Variables

1. Go to Settings > CI/CD in your GitLab project
2. Expand the Variables section
3. Add your LLM provider's API keys:
   - Click "Add Variable"
   - Add `OPENAI_API_KEY` (or other provider keys) as masked and protected variables

### 3. Configure Caching (Optional but Recommended)

The configuration above includes caching to save time and API costs. The cache:

- Stores LLM API responses
- Is keyed based on the content of your prompt files
- Is saved in `.promptfoo/cache`

### 4. Storing Results

The configuration stores the evaluation results as artifacts:

- Results are saved to `output.json`
- GitLab makes these available in the job artifacts
- Reports can include prompts, variables, outputs, and metadata; set artifact access and expiry accordingly.

## Advanced Configuration

### Adding Custom Test Steps

You can add custom steps to process the evaluation results:

```yaml
evaluate_prompts:
  script:
    - npm install -g promptfoo
    - promptfoo eval --no-share -c promptfooconfig.yaml --prompts 'prompts/**/*.json' -o output.json -o output.junit.xml
    - |
      if jq -e '.results.stats.failures > 0' output.json; then
        echo "Evaluation had failures"
        exit 1
      fi
```

### Parallel Evaluation

For large test suites, you can use GitLab's parallel feature:

```yaml
evaluate_prompts:
  parallel: 3
  script:
    - |
      prompts=$(find prompts -name "*.json" | awk "NR % $CI_NODE_TOTAL == $CI_NODE_INDEX")
      promptfoo eval --no-share -c promptfooconfig.yaml --prompts $prompts
```

### Integration with GitLab Merge Requests

GitLab can display the JUnit report in the merge request without uploading the eval to a separate sharing service. If you add a comment bot, run it in a trusted job with a narrowly scoped token and link to the pipeline rather than copying prompts or outputs into the comment.

## Example Output

After the evaluation runs, you'll see:

- Test results in the GitLab CI/CD pipeline interface
- Artifacts containing the full evaluation data
- Any test failures will cause the GitLab job to fail

## Troubleshooting

Common issues and solutions:

1. **Cache not working:**
   - Verify the cache key and paths in your configuration
   - Check that the cache path exists
   - Ensure file permissions are correct

2. **API key errors:**
   - Confirm variables are set in GitLab CI/CD settings
   - Check that variables are properly masked
   - Verify API key permissions

3. **Job timing out:**
   - Add a timeout override to your job configuration:
     ```yaml
     evaluate_prompts:
       timeout: 2 hours
     ```

For more details on Promptfoo configuration, see the [configuration reference](/docs/configuration/reference).
