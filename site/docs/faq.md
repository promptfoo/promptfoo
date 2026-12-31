---
sidebar_label: FAQ
description: Evaluate LLM outputs, run red team tests, and automate AI security checks with Promptfoo's open-source framework. Configure assertions and metrics for 50+ providers.
---

# Frequently asked questions

### What is Promptfoo?

Promptfoo is an open-source tool for running evals against AI applications. Configure prompts, targets, test cases, and assertions in YAML, then inspect the results in the CLI or web viewer. You can:

1. Systematically test prompts across multiple LLM providers.
2. Evaluate LLM outputs using various assertion types.
3. Calculate case-level pass rates, scores, latency, and reported cost.
4. Generate adversarial tests for LLM red teaming.
5. Run as a command-line tool, a library, integrate with testing frameworks, run in your CI/CD pipeline, and view results in the browser.

### What is LLM red teaming, and how does Promptfoo support it?

LLM red teaming probes an application with adversarial cases to look for selected failure modes. Promptfoo can generate cases, run them against a configured target, and grade the responses. Framework mappings are partial test mappings, not evidence of compliance with OWASP or NIST processes.

Promptfoo's red teaming capabilities allow you to:

1. Generate adversarial tests specific to your LLM application.
2. Execute tests at scale in a pre-deployment environment.
3. Analyze results to improve AI system safety and reliability.
4. Continuously monitor LLM performance against evolving threats.

For more details, see our [LLM Red Teaming Guide](/docs/guides/llm-redteaming).

### Which LLM providers does Promptfoo support?

Promptfoo supports a wide range of LLM providers, including:

1. OpenAI
2. Anthropic (Claude)
3. Google Gemini
4. Amazon Bedrock (Claude, Llama)
5. Azure OpenAI
6. Replicate
7. Hugging Face
8. Local models and custom API integrations

Promptfoo's flexible architecture allows for easy integration with new or custom LLM providers. For the most up-to-date list and integration instructions, please refer to our [Providers documentation](/docs/providers/).

### Does Promptfoo forward calls to an intermediate server?

The eval runner runs locally, but the target, judge, embedding service, proxy, or other configured integration receives the data sent to it. Promptfoo-operated services can receive data through hosted generation or grading, Cloud features, telemetry, and account or license checks. Cloud-enabled evals can also share results implicitly; use `--no-share` or `PROMPTFOO_DISABLE_SHARING=true` to disable sharing.

### Does Promptfoo store API keys?

Provider credentials are sent to the configured authentication destination. Credentials put directly in config fields, URLs, arguments, or interpolated arbitrary values can also appear in local artifacts, exports, logs, or shared data. Prefer environment references, verify the destination, and inspect artifacts before sharing; an environment reference alone is not a guarantee that a resolved value cannot be retained.

### Does Promptfoo store LLM inputs and outputs?

Eval results are stored locally by default and can include prompts, outputs, variables, and grading details. Configured targets and graders receive their inputs, and Cloud-enabled runs can share results unless disabled. `--no-share` does not remove local database entries, response caches, or exported files.

### Do you collect any PII?

Telemetry and Cloud features can send identifiers or other data to Promptfoo-operated endpoints. Setting `PROMPTFOO_DISABLE_TELEMETRY` records a one-time opt-out acknowledgment. The flag does not disable target, grader, sharing, update, registry, or media requests. See the [security policy](https://github.com/promptfoo/promptfoo/blob/main/SECURITY.md) for feature-specific data flows.

### Why do I still see one request after setting `PROMPTFOO_DISABLE_TELEMETRY`?

When the CLI or local server first records an event with telemetry disabled, it can send an opt-out acknowledgment to `r.promptfoo.app` once per process. Account, update, and other hosted requests have separate controls.

### How do I disable telemetry in the Web UI?

Start the local server with `PROMPTFOO_DISABLE_TELEMETRY=1` or `true` and reload the page. The bundled Web UI checks the server setting before starting browser analytics. Session replay stays disabled even when analytics are enabled.

If you build the Web UI yourself, `PROMPTFOO_DISABLE_TELEMETRY=true npm run build` also disables browser analytics in those assets. This build-time setting requires the literal value `true`.

### How do I configure Promptfoo for corporate networks or proxies?

Promptfoo proxy settings are configured through environment variables:

1. `HTTP_PROXY`: For HTTP requests
2. `HTTPS_PROXY`: For HTTPS requests
3. `NO_PROXY`: Comma-separated list of hosts to exclude from proxying

The proxy URL format is: `[protocol://][user:password@]host[:port]`

For example:

```bash
# Basic proxy
export HTTPS_PROXY=http://proxy.example.invalid:8080

# Proxy with authentication
export HTTPS_PROXY=http://USER:PASSWORD@proxy.example.invalid:8080

# Exclude specific hosts from proxying
export NO_PROXY=localhost,127.0.0.1,internal.example.invalid
```

Replace the reserved example host only with a proxy you control or trust. Proxy credentials in URL userinfo can be exposed through shell history, process environments, or diagnostics; use your organization's credential mechanism where available.

If you see `FTP-hosted PAC files are temporarily unsupported`, switch to an HTTP(S) proxy or serve the proxy auto-configuration file over HTTPS (`pac+https`). GPT-Live's WebSocket upgrade and Bedrock's HTTP/1.1 proxy handler reject `pac+ftp` after applying `NO_PROXY` because a failed FTP transfer can terminate the process. Bedrock's OpenAI-compatible routes, Nova Sonic, Nova Reel and Luma Ray use different transports. Do not rely on PAC to proxy those requests.

### How do I configure SSL certificates and security?

For environments with custom certificate authorities (like corporate environments), configure SSL/TLS settings using these environment variables:

1. `PROMPTFOO_CA_CERT_PATH`: Path to a custom CA certificate bundle. The path can be absolute or relative to your working directory. Invalid paths will log a warning:

   ```bash
   # Absolute path
   export PROMPTFOO_CA_CERT_PATH=/path/to/ca-bundle.crt

   # Relative path
   export PROMPTFOO_CA_CERT_PATH=./certs/ca-bundle.crt
   ```

2. `PROMPTFOO_INSECURE_SSL`: For requests using Promptfoo's shared fetch dispatcher, explicitly set this to `false` before starting the process to enable certificate verification. The shared dispatcher defaults to insecure verification when the variable is unset. Vendor SDKs and explicitly configured dispatchers can use different TLS settings.
   ```bash
   export PROMPTFOO_INSECURE_SSL=false
   ```

Remember that like all environment variables, these settings are specific to your terminal/shell instance.

### How does Promptfoo integrate with existing development workflows?

Promptfoo can be integrated into CI/CD pipelines via [GitHub Action](https://github.com/promptfoo/promptfoo-action), used with testing frameworks like Jest and Vitest, and incorporated into various stages of the development process.

### How can I use Promptfoo in a completely offline environment?

Set the following environment variables before running the CLI to turn off common hosted features:

```bash
export PROMPTFOO_DISABLE_TELEMETRY=1
export PROMPTFOO_DISABLE_UPDATE=1
export PROMPTFOO_DISABLE_REMOTE_GENERATION=true
export PROMPTFOO_DISABLE_SHARING=1
export PROMPTFOO_SELF_HOSTED=1
```

Configure only local targets and local assertions. A local target paired with a hosted grader, embedding assertion, or integration can still make external requests; the telemetry opt-out acknowledgment is another version-specific exception.

These settings are not a network firewall. For strict offline or air-gapped use, combine local/self-hosted providers with network egress controls or use Promptfoo Enterprise On-Prem.

### Do you publish an LLMs.txt?

Yes. The documentation website follows the [LLMs.txt specification](https://llmstxt.org/) so automated tools can easily index our content. You can access the files at:

- [llms.txt](https://www.promptfoo.dev/llms.txt) - Navigation and structure
- [llms-full.txt](https://www.promptfoo.dev/llms-full.txt) - Complete documentation content

**Usage with AI assistants:** Copy the llms-full.txt content into your AI assistant (ChatGPT, Claude, etc.) as a reference for Promptfoo evals, red teaming, and configuration.

### Further Reading

- [General Troubleshooting Guide](/docs/usage/troubleshooting) - Memory optimization, API keys, timeouts, and debugging
- [Red Team Troubleshooting Guide](/docs/red-team/troubleshooting/overview) - Common issues with LLM red teaming
- [Configuration Guide](/docs/configuration/guide)
- [LLM Red Teaming Guide](/docs/guides/llm-redteaming)
