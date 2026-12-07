---
sidebar_position: 31
sidebar_label: Output Formats
title: Output Formats - Results Export and Analysis
description: Export evaluation results as JSON, JSONL, CSV, HTML, YAML, or XML. Compare file contents, privacy limits, spreadsheet handling, and CI reporting options.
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

Choose an output format based on the fields you need and who will receive the file. Full exports can contain prompts, test variables, model responses, grading details, configuration, and traces. `--no-share` prevents automatic Cloud sharing; it does not remove local evaluation records, caches, or exported files.

## Quick Start

```bash
# Run without automatic Cloud sharing
promptfoo eval --no-share

# Save as HTML report
promptfoo eval --no-share --output results.html

# Export as JSON for further processing
promptfoo eval --no-share --output results.json

# Create CSV for spreadsheet analysis
promptfoo eval --no-share --output results.csv

# Generate JUnit XML for CI test-report integrations
promptfoo eval --no-share --output results.junit.xml
```

## Available Formats

### HTML Report

Generate an HTML report:

```bash
promptfoo eval --output report.html
```

**Features:**

- Interactive table with sorting and filtering
- Side-by-side output comparison
- Pass/fail statistics
- Standalone file containing evaluation data

**Use when:** Presenting results to stakeholders or reviewing outputs visually.

### JSON Output

Export structured evaluation data:

```bash
promptfoo eval --output results.json
```

**Structure:**

```json
{
  "evalId": "example-eval",
  "results": {
    "version": 3,
    "timestamp": "2024-01-15T10:30:00Z",
    "prompts": [],
    "results": [],
    "stats": {}
  },
  "config": {},
  "shareableUrl": null,
  "metadata": {}
}
```

**Use when:** Integrating with other tools or performing custom analysis.

### CSV Export

Export a table with one row per test and a group of columns for each prompt/provider pair:

```bash
promptfoo eval --output results.csv
```

**Columns include:**

- Test variables
- Model output
- Status, score, and named scores
- Grader reason and comment
- Red-team metadata, when applicable

CSV exports prefix potentially executable string cells with an apostrophe by default; finite signed numbers remain numbers. Do not disable formula escaping for untrusted outputs. Direct Google Sheets export uses a different path and can interpret raw cells as formulas; use a destination and workflow approved for the data rather than assuming CSV protections apply to Sheets.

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
outputPath: evaluations/latest_results.html
sharing: false
prompts:
  - 'Hello, {{name}}'
providers:
  - echo
tests:
  - vars:
      name: Ada
    assert:
      - type: contains
        value: Ada
```

### Multiple Output Formats

Generate multiple formats simultaneously:

```bash
promptfoo eval --no-share --output results.html results.json results.csv
```

## Output Contents

### Structured Output Fields

`json`, `yaml`, `yml`, `txt`, and Promptfoo XML outputs contain a result summary and related evaluation information:

| Field               | Description                                                                             |
| ------------------- | --------------------------------------------------------------------------------------- |
| `evalId`            | Evaluation identifier                                                                   |
| `results.timestamp` | Evaluation timestamp                                                                    |
| `results.prompts`   | Prompt/provider columns in version 3                                                    |
| `results.results`   | Per-case results, including provider, test, response, and grading fields when available |
| `results.stats`     | Aggregate statistics                                                                    |
| `config`            | Sanitized evaluation configuration                                                      |
| `metadata`          | Export and runtime metadata                                                             |
| `traces`            | Recorded traces, when available                                                         |

:::warning

`json`, `yaml`, `yml`, `txt`, `html`, and Promptfoo XML outputs include the eval `config`. Sensitive fields are redacted using Promptfoo's sanitizer rules on a best-effort basis (not comprehensive). Non-sensitive `config.env` values may still appear in exports.

JUnit XML omits the full eval config, prompts, variables, raw model outputs, assertion reasons, and provider error payloads. It still contains test names and concise failure summaries; inspect those before publishing a CI artifact.

:::

### Detailed Metrics

When available, outputs include:

- **Latency**: Response time in milliseconds
- **Token Usage**: Input/output token counts
- **Cost**: Estimated API costs
- **Error details**: Failure reasons and, depending on the source, other diagnostic text

## Analyzing Results

### JSON Processing Example

```javascript
const fs = require('fs');

// Load results
const results = JSON.parse(fs.readFileSync('results.json', 'utf8'));

// Analyze successful and unsuccessful rows by provider ID
const providerStats = {};
results.results.results.forEach((row) => {
  const provider = row.provider.id;
  if (!providerStats[provider]) {
    providerStats[provider] = { pass: 0, fail: 0 };
  }

  if (row.success) {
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

# CSV has a Status column for each prompt/provider group.
status_columns = [column for column in df.columns
                  if column == 'Status' or column.startswith('Status.')]
summary = {column: df[column].value_counts().to_dict()
           for column in status_columns}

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

# Review any summary before allowing it into version control.
```

### 4. Automate Report Generation

```bash
#!/bin/bash
# run_evaluation.sh

TIMESTAMP=$(date +%Y%m%d-%H%M%S)
promptfoo eval \
  --no-share \
  --output "reports/${TIMESTAMP}-full.json" "reports/${TIMESTAMP}-summary.html"
```

## Sharing Results

### Web Viewer

`promptfoo view` starts a web server for interactive exploration of stored results. The current server listens without a loopback-only host binding, so restrict network access before opening sensitive evaluations. A rendered result can also contain Markdown that references remote images; viewing it may contact those origins.

### Sharing HTML Reports

HTML reports include evaluation data in the file:

```bash
# Generate report
promptfoo eval --output team-review.html

# Review and distribute the file through an approved channel.
```

### Promptfoo Share

For collaborative review:

```bash
# Share results with your team
promptfoo share
```

This uploads results to the configured sharing service. Check the destination, contents, and access controls before creating or distributing a link.

## Troubleshooting

### Large Output Files

For large evaluations, prefer JSONL to avoid constructing a single large JSON string. To omit projected response outputs from supported exports, set `PROMPTFOO_STRIP_RESPONSE_OUTPUT=true` before evaluation and inspect the resulting artifact. This flag does not remove every possible copy of sensitive text from configuration, vars, grading reasons, traces, or logs.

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
