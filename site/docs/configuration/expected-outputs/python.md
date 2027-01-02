---
sidebar_position: 51
sidebar_label: Python
description: Write trusted inline or file-based Python assertions that return a verdict, numeric score, or structured grading result, and understand the execution boundary.
---

# Python assertions

Use `python` to grade an output with trusted Python code. Assertions run with the local Python process's privileges and can read files, use credentials, or make network requests. `--safe-mode` does not sandbox Python assertions.

:::tip Python Overview

For an overview of all Python integrations (providers, assertions, test generators, prompts), see the [Python integration guide](/docs/integrations/python).

:::

Inline code receives `output` and `context`. Return a Python `True` or `False` verdict, a numeric score, or a structured grading result. A numeric score passes when it meets `threshold`; without a threshold, any positive number passes.

Example:

```yaml
assert:
  - type: python
    value: output[5:10] == 'Hello'
```

Set a threshold when returning a numeric score:

```yaml
assert:
  - type: python
    value: min(len(output) / 100, 1)
    threshold: 0.8
```

## Multiline functions

Use a YAML block scalar for a single expression or a function body. A trailing newline after a single expression is fine. When the body contains several statements, use `return` to provide the verdict.

```yaml
assert:
  - type: python
    value: |
      # Insert your scoring logic here...
      if output == 'Expected output':
          return {
            'pass': True,
            'score': 0.5,
          }
      return {
        'pass': False,
        'score': 0,
      }
```

## Using test context

A `context` object is available in the Python function. Here is its type definition:

```py
from typing import Any, Dict, List, Optional, TypedDict, Union

class TraceSpan(TypedDict):
    spanId: str
    parentSpanId: Optional[str]
    name: str
    startTime: int  # Unix timestamp in milliseconds
    endTime: Optional[int]  # Unix timestamp in milliseconds
    attributes: Optional[Dict[str, Any]]
    statusCode: Optional[int]
    statusMessage: Optional[str]

class TraceData(TypedDict):
    traceId: str
    spans: List[TraceSpan]

class AssertionValueFunctionContext(TypedDict):
    # Raw prompt sent to LLM
    prompt: Optional[str]

    # Test case variables
    vars: Dict[str, Union[str, object]]

    # The complete test case
    test: Dict[str, Any]  # Contains keys like "vars", "assert", "options"

    # Log probabilities from the LLM response, if available
    logProbs: Optional[list[float]]

    # Configuration passed to the assertion
    config: Optional[Dict[str, Any]]

    # The provider that generated the response
    provider: Optional[Any]  # ApiProvider type

    # The complete provider response
    providerResponse: Optional[Any]  # ProviderResponse type

    # OpenTelemetry trace data (when tracing is enabled)
    trace: Optional[TraceData]

    # Optional shortcut to providerResponse.metadata
    metadata: Optional[Dict[str, Any]]
```

For example, if the test case has a var `example`, access it in Python like this:

```yaml
tests:
  - description: 'Test with context'
    vars:
      example: 'Example text'
    assert:
      - type: python
        value: 'context["vars"]["example"] in output'
```

Inside your assertion function, use `.get()` to supply a default for an optional variable. This uses `80` only when `threshold_percentage` is missing from `context["vars"]`. An explicit `0` stays `0`.

```py
threshold = context["vars"].get("threshold_percentage", 80)
```

## External .py

To reference an external file, use the `file://` prefix:

```yaml
assert:
  - type: python
    value: file://relative/path/to/script.py
    config:
      outputLengthLimit: 10
```

You can specify a particular function to use by appending it after a colon:

```yaml
assert:
  - type: python
    value: file://relative/path/to/script.py:custom_assert
```

If no function is specified, it defaults to `get_assert`. In a CSV `__expected` column, a bare reference such as `file://checks/grade.PY:get_assert` runs the external Python assertion. The `.py` suffix is case-insensitive.

This file will be called with an `output` string and an `AssertionValueFunctionContext` object (see above).
It expects that either a `bool` (pass/fail), `float` (score), or `GradingResult` will be returned.

Here's an example `assert.py`:

```py
from typing import Any, Dict, TypedDict, Union

# Default function name
def get_assert(output: str, context) -> Union[bool, float, Dict[str, Any]]:
    # Return only the information needed to explain the grade.
    return {
      'pass': len(output) > 10,
      'score': float(len(output) > 10),
      'reason': 'Checked output length',
    }

# Custom function name
def custom_assert(output: str, context) -> Union[bool, float, Dict[str, Any]]:
    return len(output) > 10
```

This is an example of an assertion that uses data from a configuration defined in the assertion's YML file:

```py
from typing import Any, Dict, Union

def get_assert(output: str, context) -> Union[bool, float, Dict[str, Any]]:
    return len(output) <= context.get('config', {}).get('outputLengthLimit', 0)
```

You can also return nested metrics and assertions via a `GradingResult` object:

```py
{
    'pass': True,
    'score': 0.75,
    'reason': 'Looks good to me',
    'named_scores': {'quality': 0.75},
    'named_score_weights': {'quality': 3},
    'componentResults': [{
        'pass': 'bananas' in output.lower(),
        'score': 0.5,
        'reason': 'Contains banana',
    }, {
        'pass': 'yellow' in output.lower(),
        'score': 0.5,
        'reason': 'Contains yellow',
    }]
}
```

The `quality` metric contributes `0.75 × 3 = 2.25` to its weighted total, with weight `3`, so it displays as 75%.

### GradingResult types

Here's a Python type definition you can use for the [`GradingResult`](/docs/configuration/reference/#gradingresult) object:

```py
from dataclasses import asdict, dataclass
from typing import Dict, List, Optional

@dataclass
class GradingResult:
    pass_: bool  # 'pass' is a reserved keyword in Python
    score: float
    reason: str
    component_results: Optional[List['GradingResult']] = None
    named_scores: Optional[Dict[str, float]] = None  # Appear as metrics in the UI
    named_score_weights: Optional[Dict[str, float]] = None  # Total weight per named score
```

Convert dataclass instances to dictionaries with `asdict(result)` before returning them from an assertion.

:::tip Snake case support
Python snake_case fields are automatically mapped to camelCase:

- `pass_` → `pass` (or just use `"pass"` as a dictionary key)
- `named_scores` → `namedScores`
- `named_score_weights` → `namedScoreWeights`
- `component_results` → `componentResults`
- `tokens_used` → `tokensUsed`
  :::

## Using trace data

When [tracing is enabled](/docs/tracing/), OpenTelemetry trace data is available in the optional `context["trace"]` dictionary. This allows you to write assertions based on the execution flow:

```py
def get_assert(output, context):
    # Check if trace data is available
    trace = context.get('trace')
    if trace is None:
        # Tracing not enabled, skip trace-based checks
        return True

    # Access trace spans
    spans = trace['spans']

    # OpenTelemetry span status: 0 = UNSET, 1 = OK, 2 = ERROR
    error_spans = [s for s in spans if s.get('statusCode') == 2]
    if error_spans:
        return {
            'pass': False,
            'score': 0,
            'reason': f"Found {len(error_spans)} error spans"
        }

    # Example: Calculate total trace duration
    end_times = [s['endTime'] for s in spans if s.get('endTime') is not None]
    if end_times:
        duration = max(end_times) - min(s['startTime'] for s in spans)
        if duration > 5000:  # 5 seconds
            return {
                'pass': False,
                'score': 0,
                'reason': f"Trace took too long: {duration}ms"
            }

    # Example: Check for specific operations
    api_calls = [s for s in spans if 'http' in s['name'].lower()]
    if len(api_calls) > 10:
        return {
            'pass': False,
            'score': 0,
            'reason': f"Too many API calls: {len(api_calls)}"
        }

    return True
```

Example YAML configuration:

```yaml
tests:
  - vars:
      query: "What's the weather?"
    assert:
      - type: python
        value: |
          # Ensure retrieval happened before response generation
          trace = context.get('trace')
          if trace is None:
              return True

          spans = trace['spans']
          retrieval_span = next((s for s in spans if 'retrieval' in s['name']), None)
          generation_span = next((s for s in spans if 'generation' in s['name']), None)

          if retrieval_span is None or generation_span is None:
              return False
          return retrieval_span['startTime'] < generation_span['startTime']
```

## Overriding the Python binary

By default, promptfoo will run `python` in your shell. Make sure `python` points to the appropriate executable.

If a `python` binary is not present, you will see a "python: command not found" error.

To override the Python binary, set the `PROMPTFOO_PYTHON` environment variable. You may set it to a path (such as `/path/to/python3.11`) or just an executable in your PATH (such as `python3.11`).

## Negation

Use `not-python` to invert the final pass/fail result while preserving the returned score. Numeric scores are still compared against `threshold` before the result is inverted. If the script returns a `{pass, score, reason}` object, a custom `reason` is kept when inversion turns a pass into a fail (empty reasons and the default `Assertion passed` text fall back to `Python code returned true`).

```yaml
assert:
  - type: not-python
    value: "'error' in output"
```

## Other assertion types

For more info on assertions, see [Test assertions](/docs/configuration/expected-outputs).
