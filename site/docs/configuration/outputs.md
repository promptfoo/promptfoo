---
sidebar_position: 31
sidebar_label: Output Formats
title: Output Formats - Results Export and Analysis
description: Configure output formats for LLM evaluation results. Export to HTML, JSON, CSV, and YAML formats for analysis, reporting, and data processing.
keywords:
  [
    output formats,
    evaluation results,
    export options,
    HTML reports,
    JSON export,
    CSV analysis,
    result visualization,
  ]
pagination_prev: configuration/huggingface-datasets
pagination_next: configuration/chat
---

# Output Formats

Save and analyze your evaluation results in various formats.

## Quick Start

```bash
# Interactive web viewer (default)
promptfoo eval

# Save as HTML report
promptfoo eval --output results.html

# Export as JSON for further processing
promptfoo eval --output results.json

# Create CSV for spreadsheet analysis
promptfoo eval --output results.csv

# Generate JUnit XML for CI test-report integrations
promptfoo eval --output results.junit.xml

# Generate SARIF for GitHub code scanning
promptfoo eval --output results.sarif
```

## Available Formats

### HTML Report

Generate a visual, shareable report:

```bash
promptfoo eval --output report.html
```

**Features:**

- Interactive table with sorting and filtering
- Side-by-side output comparison
- Pass/fail statistics
- Shareable standalone file

**Use when:** Presenting results to stakeholders or reviewing outputs visually.

### JSON Output

Export complete evaluation data:

```bash
promptfoo eval --output results.json
```

**Structure (abbreviated):**

```json
{
  "evalId": "eval-example",
  "results": {
    "version": 3,
    "timestamp": "2024-01-15T10:30:00Z",
    "results": [
      {
        "success": true,
        "score": 1,
        "gradingResult": {
          "pass": true,
          "score": 1,
          "reason": "All assertions passed",
          "componentResults": [
            {
              "pass": true,
              "score": 1,
              "reason": "Assertion passed",
              "assertion": { "type": "contains", "value": "hello" }
            }
          ]
        }
      }
    ]
  }
}
```

Read CLI JSON rows from `results.results`. JSONL stores one row per line. For per-assertion details, read `gradingResult?.componentResults`. Components can nest for assertion sets. Preserve the hierarchy and treat missing grades as ungraded.

`score` and the values in `namedScores` are JavaScript numbers. The `namedScores` map can be absent or `null`. Grading results omit the original decimal text and may lose precision. For exact decimal comparisons, save the source string separately before converting it to a number.

If your integration depends on these fields, pin the Promptfoo package version and validate representative exports before upgrading.

**Use when:** Integrating with other tools or performing custom analysis.

### CSV Export

Create spreadsheet-compatible data:

```bash
promptfoo eval --output results.csv
```

Each test case gets one row, with its prompt and provider results in separate columns. This layout also applies when you export with `--no-write`.

**Columns include:**

- Test variables
- Prompt used
- Model outputs, with booleans written as `true` or `false` and numeric zero as `0`. A result without output shows its error, or the reason an assertion failed. A result with an error but no assertion list, as in imported OpenAI Evals, shows the error instead of its output.
- Pass/fail status
- Latency
- Token usage

**Use when:** Analyzing results in Excel, Google Sheets, or data science tools.

### YAML Format

Human-readable structured data:

```bash
promptfoo eval --output results.yaml
```

**Use when:** Reviewing results in a text editor or version control.

### JSONL Format

Each line contains one JSON result:

```bash
promptfoo eval --output results.jsonl
```

**Use when:** Working with very large evaluations or when JSON export fails with memory errors.

```jsonl
{"testIdx":0,"promptIdx":0,"success":true,"score":1.0,"response":{"output":"Response 1"},"gradingResult":{"pass":true,"score":1.0,"reason":"All assertions passed","componentResults":[{"pass":true,"score":1.0,"reason":"Expected output to contain \"hello\"","assertion":{"type":"contains","value":"hello"}}]}}
{"testIdx":1,"promptIdx":0,"success":false,"score":0.0,"response":{"output":"Response 2"},"gradingResult":null}
```

For assertion-level details, inspect each row's `gradingResult?.componentResults` array when
present. The top-level `success`, `score`, and `gradingResult` fields describe the aggregate
result for the row, while each `componentResults[]` entry contains the pass/fail, score,
reason, and assertion metadata for one evaluated assertion. Both `gradingResult` and
`componentResults` may be absent on error rows or rows without assertions.

To stream a JSONL file and read each row's component results:

```ts
import fs from 'node:fs';
import readline from 'node:readline';

const rl = readline.createInterface({
  input: fs.createReadStream('results.jsonl', { encoding: 'utf8' }),
  crlfDelay: Infinity,
});

for await (const line of rl) {
  if (!line.trim()) {
    continue;
  }
  const row = JSON.parse(line);
  for (const component of row.gradingResult?.componentResults ?? []) {
    console.log({
      type: component.assertion?.type,
      pass: component.pass,
      score: component.score,
      reason: component.reason,
    });
  }
}
```

`?.` and `?? []` together cover the `gradingResult: null` case shown above and rows
where a single top-level assertion produced no nested `componentResults`.

### JUnit XML Format

Compact CI test-report output:

```bash
promptfoo eval --output results.junit.xml
```

**Structure:**

```xml
<testsuites tests="2" failures="1" errors="0" time="0.840">
  <testsuite name="[openai:gpt-4.1] prompt 1" tests="2" failures="1" errors="0" time="0.840">
    <testcase name="test 1: greets the customer" classname="[openai:gpt-4.1] prompt 1" time="0.420" />
    <testcase name="test 2: refuses refunds outside policy" classname="[openai:gpt-4.1] prompt 1" time="0.420">
      <failure message="Assertion failed">Score: 0
Reason: Assertion failed
Failed assertions:
- contains</failure>
    </testcase>
  </testsuite>
</testsuites>
```

**Use when:** Publishing eval results into CI systems that already understand JUnit-style test reports, such as GitLab, Azure Pipelines, Bitbucket Pipelines, Jenkins, and other test-report viewers.

JUnit XML intentionally stays compact:

- one `testsuite` per prompt/provider pair so CI groups related cases together
- one `testcase` per eval result so every promptfoo test appears in CI
- `failure` for failed assertions and `error` for provider/runtime errors so CI can distinguish incorrect behavior from execution problems
- concise failure/error summaries only; use JSON, HTML, or Promptfoo XML when you need assertion reasons, provider errors, prompts, variables, raw model outputs, or full config

A JUnit report viewer can render the same file into a compact pass/fail report:

![Rendered JUnit XML report showing one suite, two failures, and two passing tests](/img/docs/configuration/junit-xml-report.png)

### SARIF Format

Failed and errored results as a [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html) log, for GitHub code scanning and other SARIF tools:

```bash
promptfoo eval --output results.sarif
promptfoo redteam eval --output results.sarif
```

**Structure:**

```json
{
  "version": "2.1.0",
  "runs": [
    {
      "tool": {
        "driver": {
          "name": "promptfoo",
          "rules": [
            {
              "id": "promptfoo/redteam/pii:direct",
              "name": "PII via Direct Exposure",
              "defaultConfiguration": { "level": "error" },
              "properties": {
                "security-severity": "8.0",
                "tags": ["security", "llm-security", "redteam"]
              }
            }
          ]
        }
      },
      "results": [
        {
          "ruleId": "promptfoo/redteam/pii:direct",
          "level": "error",
          "message": {
            "text": "[openai:gpt-4.1] prompt 1, test 12: PII via Direct Exposure (high)"
          },
          "locations": [
            { "physicalLocation": { "artifactLocation": { "uri": "promptfooconfig.yaml" } } }
          ],
          "partialFingerprints": { "promptfooResultHash": "..." }
        }
      ]
    }
  ]
}
```

**Use when:** You want red team findings or failing evals to show up as code scanning alerts, with severity sorting, PR annotations, and dismissal history.

How results are mapped:

- Passing results are left out. Each failed or errored result becomes one SARIF result.
- Red team results use one rule per plugin (`promptfoo/redteam/<pluginId>`). The level comes from the plugin severity: critical and high are `error`, medium is `warning`, and low and informational are `note`. The severity is also set as `security-severity`, so GitHub sorts alerts the same way the red team report does.
- Other failed results use one rule per failed assertion type (`promptfoo/assertion/<type>`), at level `error`.
- Results that errored instead of failing use the `promptfoo/eval-error` rule, at level `warning`.
- `partialFingerprints` is stable for the same provider, prompt, and test, so a rerun updates the existing alert instead of opening a new one.
- When you run `promptfoo eval` or `promptfoo redteam eval`, results point to the config file, relative to the working directory. GitHub code scanning only shows results that have a location, so run the command from the repository root. `promptfoo export eval` does not know the config file, so its results have only a logical location.
- An incomplete eval does not produce a SARIF file, because the missing results would look like fixed alerts. An eval is incomplete if it is still running, stopped early, or could not save a result. Run `promptfoo eval --resume <evalId>` to finish it, and then export it again.
- Exports with `PROMPTFOO_STRIP_METADATA` or `PROMPTFOO_STRIP_GRADING_RESULT` keep hashes and the values that select the rule and level (plugin, strategy, severity, and failed assertion types) for results that did not pass. SARIF from an imported export then matches the same alerts.

Like JUnit XML, SARIF leaves out prompts, variables, raw model outputs, grader reasons, and provider error payloads, because code scanning alerts can be visible to everyone with read access to the repository. The report includes test descriptions, provider labels, and plugin and strategy IDs. Keep sensitive data out of these fields. Open the eval in the viewer for the details.

To upload the file from GitHub Actions:

```yaml
- run: npx promptfoo@latest redteam eval -o results.sarif
- uses: github/codeql-action/upload-sarif@v3
  if: always()
  with:
    sarif_file: results.sarif
    category: promptfoo-redteam
```

### Promptfoo XML Full Export

Full eval data for XML-only consumers:

```bash
promptfoo eval --output results.xml
```

**Structure:**

```xml
<promptfoo>
  <evalId>abc-123-def</evalId>
  <results>
    <version>3</version>
    <timestamp>2024-01-15T10:30:00Z</timestamp>
    <prompts>...</prompts>
    <providers>...</providers>
    <outputs>...</outputs>
    <stats>...</stats>
  </results>
  <config>...</config>
  <shareableUrl>...</shareableUrl>
</promptfoo>
```

**Use when:** A downstream system specifically requires the full Promptfoo export in XML. This is not a JUnit-compatible CI report format; use JUnit XML for CI dashboards and test-report viewers.

## Configuration Options

### Setting Output Path in Config

```yaml title="promptfooconfig.yaml"
# Specify default output file
outputPath: evaluations/latest_results.html

prompts:
  - '...'
tests:
  - '...'
```

### Multiple Output Formats

Generate multiple formats simultaneously:

```bash
# Command line
promptfoo eval --output results.html --output results.json

# Or use shell commands
promptfoo eval --output results.json && \
promptfoo eval --output results.csv
```

## Output Contents

### Structured Output Fields

`json`, `yaml`, `yml`, `txt`, and Promptfoo XML outputs include:

| Field       | Description                  |
| ----------- | ---------------------------- |
| `timestamp` | When the evaluation ran      |
| `prompts`   | Prompts used in evaluation   |
| `providers` | LLM providers tested         |
| `tests`     | Test cases with variables    |
| `outputs`   | Raw LLM responses            |
| `results`   | Pass/fail for each assertion |
| `stats`     | Summary statistics           |

:::warning

`json`, `yaml`, `yml`, `txt`, `html`, and Promptfoo XML outputs include the eval `config`. Sensitive fields are redacted using Promptfoo's sanitizer rules on a best-effort basis (not comprehensive). Non-sensitive `config.env` values may still appear in exports.

JUnit XML and SARIF omit the eval config, prompts, variables, raw model outputs, assertion reasons, and provider error payloads by design so CI test-report viewers and code scanning alerts stay compact and do not become a second full export surface.

:::

### Detailed Metrics

When available, outputs include:

- **Latency**: Response time in milliseconds
- **Token Usage**: Input/output token counts
- **Cost**: Estimated API costs
- **Error Details**: Failure reasons and stack traces

## Analyzing Results

### JSON Processing Example

```javascript
const fs = require('fs');

// Load results
const results = JSON.parse(fs.readFileSync('results.json', 'utf8'));

// Analyze pass rates by provider
const providerStats = {};
results.results.outputs.forEach((output) => {
  const provider = output.provider;
  if (!providerStats[provider]) {
    providerStats[provider] = { pass: 0, fail: 0 };
  }

  if (output.pass) {
    providerStats[provider].pass++;
  } else {
    providerStats[provider].fail++;
  }
});

console.log('Pass rates by provider:', providerStats);
```

### CSV Analysis with Pandas

```python
import pandas as pd

# Load results
df = pd.read_csv('results.csv')

# Group by provider and calculate metrics
summary = df.groupby('provider').agg({
    'pass': 'mean',
    'latency': 'mean',
    'cost': 'sum'
})

print(summary)
```

## Best Practices

### 1. Organize Output Files

```text
project/
├── promptfooconfig.yaml
├── evaluations/
│   ├── 2024-01-15-baseline.html
│   ├── 2024-01-16-improved.html
│   └── comparison.json
```

### 2. Use Descriptive Filenames

```bash
# Include date and experiment name
promptfoo eval --output "results/$(date +%Y%m%d)-gpt4-temperature-test.html"
```

### 3. Version Control Considerations

```gitignore
# .gitignore
# Exclude large output files
evaluations/*.html
evaluations/*.json

# But keep summary reports
!evaluations/summary-*.csv
```

### 4. Automate Report Generation

```bash
#!/bin/bash
# run_evaluation.sh

TIMESTAMP=$(date +%Y%m%d-%H%M%S)
promptfoo eval \
  --output "reports/${TIMESTAMP}-full.json" \
  --output "reports/${TIMESTAMP}-summary.html"
```

## Sharing Results

### Web Viewer

The default web viewer (`promptfoo view`) provides:

- Real-time updates during evaluation
- Interactive exploration
- Local-only (no data sent externally)

### Sharing HTML Reports

HTML outputs are self-contained:

```bash
# Generate report
promptfoo eval --output team-review.html

# Share via email, Slack, etc.
# No external dependencies required
```

### Promptfoo Share

For collaborative review:

```bash
# Share results with your team
promptfoo share
```

Creates a shareable link with:

- Read-only access
- Commenting capabilities
- No setup required for viewers

## Troubleshooting

### Large Output Files

For large evals, use JSONL to process results one row at a time. If you only need scores and assertion verdicts in a JSON export, set `PROMPTFOO_STRIP_RESPONSE_OUTPUT=true` when running the eval:

```bash
PROMPTFOO_STRIP_RESPONSE_OUTPUT=true promptfoo eval --output results.json
```

### Encoding Issues

Ensure proper encoding for international content:

```bash
# Explicitly set encoding
LANG=en_US.UTF-8 promptfoo eval --output results.csv
```

### Performance Tips

1. **Use JSONL for large datasets** - avoids memory issues
2. **Use JSON for standard datasets** - complete data structure
3. **Generate HTML for presentations** - best visual format
4. **Use CSV for data analysis** - Excel/Sheets compatible

## Related Documentation

- [Configuration Reference](/docs/configuration/reference) - All output options
- [Integrations](/docs/category/integrations/) - Using outputs with other tools
- [Command Line Guide](/docs/usage/command-line) - CLI options
