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

## Configuration

To configure the Go provider, you need to specify the path to your Go script and any additional options you want to pass to the script. Here's an example configuration in YAML format:

```yaml
providers:
  - id: 'file://path/to/your/script.go'
    label: 'Go Provider' # Optional display label for this provider
    config:
      additionalOption: 123
```

Go providers can reuse cached replies across evals and when a test moves. Older cache entries are ignored because they can match a different function or test. Promptfoo checks the module’s Go source files and module manifests for changes before reusing a response. Detected credentials in the arguments or subprocess environment, including an inherited `OPENAI_API_KEY`, bypass the cache. Promptfoo also skips reuse for strings that look like serialized JSON objects, signed tokens or custom header lines, even when they contain no secrets.

Build settings can select a different implementation. Promptfoo bypasses caching for an active user Go environment file, a custom `GOENV` path, or nonempty overrides for `GOFLAGS`, `GOEXPERIMENT`, `GOOS`, `GOARCH`, `GOROOT`, `GOTOOLCHAIN` (including `local`), `GOWORK`, `GOFIPS140`, `GO111MODULE`, architecture settings such as `GOAMD64`, or `CGO_*`. Go can select different files depending on whether a C compiler is installed. Promptfoo skips caching when it detects `cgo` build constraints or a possible `import "C"`. This conservative check can also match ordinary string literals. Modules with assembly or prebuilt object inputs (`.s`, `.sx`, `.syso`) bypass the cache because their build dependencies can extend beyond Go sources.

The script still receives runtime identifiers such as `ctx.vars.__evalId`, `ctx.vars.__evalStepId` and `ctx.testIdx`. Trace correlation IDs are also excluded. If your output depends on these IDs, embedded assets or other external state, run with `--no-cache`. Credential detection is heuristic. Also disable caching when your script relies on custom credentials that Promptfoo may not recognize.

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

Use a named, importable package as shown above when the provider lives in a regular Go module.
Promptfoo builds its generated entry point separately and imports the package through the module
path from `go.mod`, so repository-wide commands such as `go build ./...` continue to work. The
`CallApi` symbol must be exported. Existing `package main` providers remain supported, but a provider
without its own `main` function cannot also be built as a standalone command.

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
