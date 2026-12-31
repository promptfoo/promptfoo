---
sidebar_label: Custom Go (Golang)
description: Write an experimental custom Go provider for Promptfoo, implement the exported CallApi function, and run a local fixture from an importable Go module.
---

# Custom Go Provider

The experimental Go provider loads trusted local Go code and calls its exported `CallApi` function for each prompt. The function can execute host code or call external services; review the provider and its dependencies before running it. The current generated wrapper supports `CallApi`, not embedding or classification methods.

:::info
The golang provider is experimental
:::

## Quick Start

You can initialize a new Go provider project using:

```sh
npx promptfoo@latest init --example provider-golang
```

## Provider Interface

Your Go code must implement the `CallApi` function with this signature:

```go
func CallApi(prompt string, options map[string]interface{}, ctx map[string]interface{}) (map[string]interface{}, error)
```

The function should:

- Accept a prompt string and configuration options
- Return a map containing an "output" key with the response
- Return an error if the operation fails

Export the function as `CallApi`. Provider ids can omit the function suffix or use
`:CallApi` or `:call_api`; other names are rejected.

Place the provider inside a Go module with a `go.mod` in its directory or an ancestor.

## Configuration

Set the provider file path and pass custom values through `config`:

```yaml
providers:
  - id: 'file://path/to/your/script.go'
    label: 'Go Provider' # Optional display label for this provider
    config:
      additionalOption: 123
```

## Example Implementation

Create an importable module in a disposable directory:

```bash
go mod init example.invalid/promptfoo-fixture
```

```go title="provider.go"
package provider

import (
    "errors"
    "strings"
)

func CallApi(prompt string, options map[string]interface{}, ctx map[string]interface{}) (map[string]interface{}, error) {
    if strings.TrimSpace(prompt) == "" {
        return nil, errors.New("prompt is empty")
    }
    return map[string]interface{}{"output": prompt}, nil
}
```

## Package layout

Use a named, importable package for providers in a regular Go module. Promptfoo builds a
separate entry point and imports the whole package, including helpers in sibling files.
The module remains buildable with `go build ./...`.

Legacy `package main` providers compile only the selected file alongside promptfoo's
entry point. Keep helpers in that file and omit `func main()`. This lets several providers
with their own `CallApi` share a directory, but those files cannot form a standalone Go command.

## Using the Provider

```yaml title="promptfooconfig.yaml"
providers:
  - file://./provider.go
prompts:
  - 'synthetic fixture'
tests:
  - assert:
      - type: equals
        value: synthetic fixture
```

Run `npx promptfoo eval --no-share`. This fixture executes local Go code and makes no model or grader request. If you add a hosted API client, configure its credential outside persisted provider options, validate failures without returning raw upstream data, and disclose the recipient and billing.
