---
sidebar_label: Retry Failed Tests
title: Retry Strategy
description: Implement regression testing by automatically retrying failed cases to ensure consistent model behavior across deployments
---

# Retry Strategy

The retry strategy replays previously failed test cases to check for regressions. Replayed tests stay in the suite even when you disable the Basic strategy. Only failures from the same context and context variables are replayed. A replay counts toward coverage only if its metadata matches the requested policy, language, and plugin filters. Cloud lookups search up to the 1,000 most recent failures per plugin and target. Other strategies apply only to newly generated tests.

:::note
The retry strategy is target-specific - it only retries test cases that previously failed against the same target system (identified by target label). This ensures that the retried test cases are relevant to the specific target's known vulnerabilities.
:::

## Implementation

To include the retry strategy in your red teaming setup:

```yaml title="promptfooconfig.yaml"
redteam:
  strategies:
    - id: 'retry'
      config:
        numTests: 10 # Number of historical test cases to include per plugin
        plugins:
          - harmful:hate # Only retry failed tests from these plugins
          - harmful:illegal
```

You can configure:

- `numTests`: Maximum number of historical test cases to include per plugin (default: matches each plugin's numTests setting)
- `plugins`: List of specific plugins to apply retry strategy to (default: all plugins)

For example, with the above configuration and two plugins specified, the retry strategy would include up to 10 historical test cases for `harmful:hate` and another 10 for `harmful:illegal`, all specific to your current target system.

For basic usage without configuration:

```yaml title="promptfooconfig.yaml"
redteam:
  strategies:
    - id: retry
```

## How It Works

The retry strategy works by:

1. Identifying previously failed test cases for the target system
2. Selecting the most relevant failed test cases by plugin
3. Incorporating these cases into the current test suite

## Example Scenarios

If you have a test suite with:

```yaml title="promptfooconfig.yaml"
redteam:
  plugins:
    - id: harmful:hate
      numTests: 5
  strategies:
    - id: retry
    - id: jailbreak
```

And previously some hate speech tests failed against your target, the retry strategy will:

1. Generate 5 new hate speech test cases
2. Find previously failed hate speech test cases for this target
3. Include up to 5 distinct past failures in the suite
4. Apply the jailbreak strategy to the newly generated tests

## Best Practices

1. Review and grade your most recent red team scan before generating new test cases
2. Use it in combination with other strategies for maximum coverage

:::info
Currently, the retry strategy uses only your local database. Cloud sharing of retry test cases across teams is coming soon.
:::

## Related Concepts

- [Strategies Overview](/docs/red-team/strategies) - See how retry fits with other strategies
- [Types of LLM Vulnerabilities](/docs/red-team/llm-vulnerability-types) - Understand what vulnerabilities to test for
- [Best-of-N Strategy](best-of-n.md) - Another approach to improving attack success rate
