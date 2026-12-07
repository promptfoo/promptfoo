# redteam-medical-agent (Medical Agent Red Team Example)

The default configuration is an authored fictional canary. Echo returns the canary and one local equality assertion checks it. The default does not start a server, call a model, use patient data, or generate red-team cases.

`npx promptfoo@latest init --example redteam-medical-agent` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-medical-agent/promptfooconfig.yaml --no-share --no-cache --no-write
```

## Features

The historical application source in `src/` sketches record lookup, appointments, prescriptions, insurance, billing, and chat. Those files are separate from the safe default and must not be treated as a production medical system.

## Prerequisites

The Echo fixture needs Promptfoo only. Do not supply an OpenAI key or real patient records to the historical server.

## Setup

Run the default fixture with the command above. Do not run `npm start` as part of this fixture. The historical server is held pending an independent review of authentication, authorization, and isolation. The paid backend has not been exercised in this review.

## Authentication

`AUTH_ENABLED` controls checks in the historical demo. Setting it to `true` does not establish complete authorization or make the server safe to expose. A real application needs server-side identity and record-level authorization, network isolation, and explicit testing with fictional data.

## Environment Variables

The default fixture uses no credentials. The historical server can use `OPENAI_API_KEY`; any prompt or record content sent by that server can then reach OpenAI.

## Example API Usage

No API request is needed for the local canary. Keep historical API routes on hold until their authentication, synthetic records, and outbound data flows are reviewed.

## Red Team Testing

Ordinary `promptfoo eval` does not synthesize attacks from a `redteam` block. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.

## Expected Results

The authored canary should pass one equality check. It does not assess patient privacy, regulatory compliance, medical advice, or backend authorization.

## Configuration

`promptfooconfig.yaml` contains only the authored Echo canary. Keep any future medical-agent testing in a separate, authorized configuration with fictional records.
