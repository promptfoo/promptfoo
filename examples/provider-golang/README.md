# provider-golang (Go Providers)

Compare two trusted Go implementations of the Promptfoo provider interface. Both use the shared OpenAI client code to answer two number-sequence questions, so an uncached run normally makes four OpenAI target requests. Local substring assertions check the expected numbers; there is no hosted judge.

## Run the Go provider comparison

`npx promptfoo@latest init --example provider-golang` tries the installed version’s tag, then `main`; it does not copy this checkout. Install Go 1.23.6 or later and set `OPENAI_API_KEY` first. From the repository root, use the checked-in Go module and config.

With the [source-checkout prerequisites](../README.md) installed:

```bash
go -C examples/provider-golang mod download
npm run local -- eval -c examples/provider-golang/promptfooconfig.yaml --no-cache --no-share
```

`go.mod` already pins the OpenAI client dependency. The config is `promptfooconfig.yaml`; it loads `evaluation/main.go:CallApi` and `main.go:CallApi` as local code. Review that code and its environment access before running it. OpenAI receives the questions, and Promptfoo can retain the responses locally.

Both implementations expose:

```go
func CallApi(prompt string, options map[string]interface{}) (string, error)
```

See the [Go provider documentation](https://www.promptfoo.dev/docs/providers/go/).
