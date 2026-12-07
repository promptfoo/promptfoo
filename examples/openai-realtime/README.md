# openai-realtime (OpenAI Realtime API Example)

Send three authored questions to an OpenAI Realtime model over WebSocket and grade each response with a separate text rubric. The default run can create three paid Realtime sessions and three rubric-judge requests, excluding retries. Audio, transcripts, and grading details can be stored locally; an enabled Cloud account can share results unless you disable sharing.

## Quick Start

`npx promptfoo@latest init --example openai-realtime` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not assume it matches this reviewed configuration. Use the [source checkout](../README.md#run-the-checked-in-version).

## Setup

Set `OPENAI_API_KEY` through your approved secret mechanism and verify the target and judge model recipients before running. Configure an explicit text judge when the default grading destination is not acceptable.

### Custom endpoints and local development

The provider converts an HTTPS base URL to WSS and HTTP to WS. A custom endpoint receives the request and may receive the configured bearer credential. Never point a real OpenAI key at an unverified gateway. This fragment uses a reserved, non-routable example host:

```yaml title="Provider fragment"
providers:
  - id: openai:realtime:gpt-realtime-1.5
    config:
      apiBaseUrl: https://realtime.example.invalid/v1
      modalities: [text]
```

Use a separate test credential and loopback endpoint for an authored local mock.

## Files

- `promptfooconfig.yaml`: three questions, one Realtime target, and rubric assertions.
- `promptfooconfig-gpt-realtime.yaml` and `test-webui-audio.yaml`: additional audio configurations.
- `promptfooconfig-function-calling.js`: trusted local function handler example.
- `realtime-input.json`: default prompt template.
- `promptfooconfig-conversation.yaml` and `realtime-conversation.js`: historical multi-turn example; see the limitation below.

## Multi-Turn Conversations

The historical conversation configuration uses a JavaScript prompt function. In the current evaluator, automatic `_conversation` detection parses the prompt's raw source as a template; JavaScript source can therefore be treated as not referencing the variable. Do not use this configuration to claim that prior turns were delivered to the model or that thread scheduling was enforced until that behavior is independently verified.

### How Multi-Turn Conversations Work

Conversation history must actually be supplied in each Realtime request. A `conversationId` label alone does not prove the prompt received history or that target-side state persisted.

#### Key Components

Inspect the rendered messages, test ordering, and provider responses for a synthetic two-turn fixture before interpreting follow-up answers.

#### How Conversation State is Maintained

The provider opens a WebSocket session for a request. Where Promptfoo reconstructs history across evaluation rows, that depends on the evaluator attaching `_conversation` and the prompt serializing it. Verify both stages.

### Example Conversation Flow

A synthetic first turn can introduce a fictional marker; a second turn can ask for it. Check the actual second request rather than crediting an answer that could be guessed from the prompt.

### JavaScript Prompt Function

`realtime-conversation.js` formats messages from `vars._conversation` when that variable exists. The function cannot supply missing history by itself.

### Alternative: JSON Template with Nunjucks

A loop template is template source, not literal JSON. Use escaping such as `dump` for inserted strings, then inspect the rendered JSON. Do not treat the historical template as proof that the JavaScript path works.

### Conversation Threads

Record which rows belong to each synthetic conversation and confirm that one thread's messages do not enter another. This is an evaluation observation, not application-level session isolation.

## About the Realtime API Implementation

The provider creates a WebSocket connection, sends structured messages, and collects response events. Model, modality, and tool support depend on the selected endpoint and model.

### Connection Details

The first-party endpoint uses `wss://api.openai.com/v1/realtime?model=...` and authenticates with a bearer header. A proxy or custom base URL changes the credential recipient.

### Message Format Requirements

Use native content items such as `input_text`, supported audio inputs, or supported image inputs. Confirm the selected model accepts the requested modalities; a text transcript is not evidence of audio quality.

### Function Calling Support

Declaring a function lets the model request it. A configured `functionCallHandler` can execute trusted local code and return its result to the model. Validate the name and arguments before any side effect, and bound handler time and tool rounds.

#### Implementing a Custom Function Handler

Review `promptfooconfig-function-calling.js` before running it. The handler receives model-controlled arguments; a function-call request alone does not prove successful execution or a backend state change. Avoid including private arguments or exception text in logs.

## Audio Support

Audio output can contain sensitive speech and may be retained in local result media or exported artifacts.

### Supported Models and Features

Check the current OpenAI model catalog for Realtime model availability, voices, and input/output capabilities. Do not infer current access from a checked-in historical model ID.

### Audio Configuration

```yaml title="Provider fragment"
providers:
  - id: openai:realtime:gpt-realtime-1.5
    config:
      modalities: [text, audio]
      voice: alloy
```

### Audio Examples

Inspect the optional audio configurations separately; they can make additional paid sessions and store generated media.

## Running the Example

From the repository root after completing setup:

```bash
npm run local -- eval -c examples/openai-realtime/promptfooconfig.yaml --no-share
```

This retains local results for inspection. Add `--no-write` only if you do not need a persisted evaluation. `--no-cache` can force additional paid requests.

## Troubleshooting WebSocket Connection Issues

Check the destination, credential, project access, model availability, proxy policy, and response status. Treat raw WebSocket diagnostics as sensitive and avoid copying credentials or audio into tickets.

### Alternative API Usage

A Chat or Responses configuration tests a different endpoint and model behavior. It is not a substitute for measuring Realtime audio or WebSocket behavior.
