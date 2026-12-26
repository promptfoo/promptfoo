---
sidebar_label: GitLab CI
description: Automate LLM testing in GitLab CI pipelines with Promptfoo. Configure caching, API keys, and evaluation workflows to validate prompts and models in your CI/CD process.
---

# Setting up Promptfoo with GitLab CI

This guide shows how to integrate Promptfoo's LLM evaluation into your GitLab CI pipeline. This allows you to automatically test your prompts and models whenever changes are made to your repository.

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
    - promptfoo eval -c promptfooconfig.yaml --prompts prompts/**/*.json --share -o output.json -o output.junit.xml
  variables:
    OPENAI_API_KEY: ${OPENAI_API_KEY}
    PROMPTFOO_CACHE_PATH: .promptfoo/cache
  cache:
    key:
      files:
        - prompts/**/*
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
- The `--share` flag creates a shareable web URL for results

## Advanced Configuration

### Adding Custom Test Steps

You can add custom steps to process the evaluation results:

```yaml
evaluate_prompts:
  script:
    - npm install -g promptfoo
    - promptfoo eval -c promptfooconfig.yaml --prompts prompts/**/*.json --share -o output.json -o output.junit.xml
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
      promptfoo eval -c promptfooconfig.yaml --prompts $prompts
```

### Integration with GitLab Merge Requests

You can configure the job to post results as merge request comments:

```yaml
evaluate_prompts:
  script:
    - npm install -g promptfoo
    - |
      OUTPUT=$(promptfoo eval -c promptfooconfig.yaml --prompts prompts/**/*.json --share -o output.junit.xml)
      SHARE_URL=$(echo "$OUTPUT" | grep "View results:" | cut -d' ' -f3)
      echo "Evaluation Results: $SHARE_URL" | tee merge_request_comment.txt
  artifacts:
    reports:
      junit: output.junit.xml
    paths:
      - merge_request_comment.txt
  after_script:
    - |
      if [ -n "$CI_MERGE_REQUEST_IID" ]; then
        curl --request POST \
          --header "PRIVATE-TOKEN: ${GITLAB_API_TOKEN}" \
          --data-urlencode "body=$(cat merge_request_comment.txt)" \
          "${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/merge_requests/${CI_MERGE_REQUEST_IID}/notes"
      fi
```

## Example Output

After the evaluation runs, you'll see:

- Test results in the GitLab CI/CD pipeline interface
- Artifacts containing the full evaluation data
- A shareable link to view results in the promptfoo web viewer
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
