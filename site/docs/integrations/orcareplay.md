---
title: OrcaReplay record and replay
sidebar_label: OrcaReplay
sidebar_position: 101
description: Record OpenAI-compatible Promptfoo provider requests with OrcaReplay, replay saved responses, and verify capture while avoiding cache and endpoint conflicts.
---

# OrcaReplay integration

[OrcaReplay](https://github.com/Continuum-AI-Corp/OrcaReplay) lets you rerun an eval against recorded provider responses. For example, you can change a deterministic assertion and check it against the same model output.

## Setup

Use a synthetic test case with an `openai:chat:*` provider. Recording sends live requests that can incur charges. Treat traces as sensitive because they can contain prompts and model outputs.

Install both CLIs in an environment that meets [Promptfoo's requirements](/docs/installation/).

```bash
npm install -g promptfoo orcareplay@0.5.0
```

## Route requests through the recorder

The `generic-openai` adapter sets `OPENAI_BASE_URL` for the child process. Before recording or replaying, check for settings that would route requests around the recorder and incur charges.

- Remove `apiHost` and `apiBaseUrl` from the provider config.
- Clear `OPENAI_API_HOST` and `OPENAI_API_BASE_URL` in the shell, environment files and eval config.
- Remove `OPENAI_BASE_URL` from provider and top-level `env` blocks and from environment files loaded by `--env-file`, `DOTENV_PATH`, or the default `.env`. A dotenv override can replace the recorder’s URL.

If you need a custom upstream, configure it through OrcaReplay. Promptfoo ignores `OPENAI_API_BASE`.

Run this command from the eval directory. `--no-cache` keeps Promptfoo's response cache from satisfying requests during either run. `--no-share` disables automatic Cloud sharing.

```bash
orca record generic-openai -- promptfoo eval --no-cache --no-share
```

Check that the capture summary includes every expected request, including any graders and embeddings. If requests are missing, check the adapter and endpoint settings before continuing. From the same directory, replay the last recording and verify the match count.

```bash
orca replay last
```

## Limits

- A recorded response tells you what the model returned once. Replaying a grader also reuses its old judgment.
- Replay runs your eval code again. Custom providers, assertions and hooks can still access the network or change local state.
- `--loose` allows live calls on a miss. A continuation with `--from` and `--model` can also incur charges. Promptfoo can still label and price the result using the original provider.
