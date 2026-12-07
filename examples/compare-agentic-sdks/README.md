# compare-agentic-sdks (Agentic SDK Comparison)

Run a labeled smoke exercise against a deliberately vulnerable Python fixture with Codex SDK, Claude Agent SDK, OpenCode SDK, and a plain OpenAI Chat target. The fixture source marks planted issues with `# BUG`. This is not an independent vulnerability-detection benchmark or a fair comparison of agent speed, accuracy, or security.

## Run the agent SDK comparison

```bash
npx promptfoo@latest init --example compare-agentic-sdks
cd compare-agentic-sdks
```

The three agent configurations can read files or use local tools; `working_dir: ./test-codebase` selects a starting directory but does not confine reads or commands to it. Run untrusted exercises only inside an independently restricted OS or container environment with synthetic files and scoped credentials. Agents may make multiple paid model and tool requests; four configured evaluation rows do not bound internal request counts. The plain Chat target receives only the prompt and has no fixture-reading tool in this config.

The local assertion rewards JSON structure and category labels, or keyword mentions in text. It does not validate each finding against file state. One planted example concerns CVV storage under the PCI DSS payment-card standard; the exercise does not establish legal or PCI compliance. Before an authorized run, verify model availability and each provider's data destination, disable sharing if intended, and review local results, traces, and caches for file contents.
