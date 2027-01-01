---
title: 'ElevenLabs'
description: 'Configure ElevenLabs speech generation, transcription, and audio processing providers in Promptfoo, review destinations, and inspect returned audio or text.'
---

# ElevenLabs

Use ElevenLabs TTS to generate audio, STT to transcribe a recording, or separate alignment and isolation providers to process audio. Each uncached request sends the supplied text or recording to ElevenLabs; generated audio and transcripts can be stored in eval results, exported, or shared to Promptfoo Cloud when sharing is enabled. The legacy agent simulation is archived below, not a supported capability.

:::tip

For a step-by-step tutorial, see the [Evaluating ElevenLabs voice AI guide](/docs/guides/evaluate-elevenlabs/).

:::

## Quick Start

Set `ELEVENLABS_API_KEY` in your shell or a trusted local environment file, and choose a voice available to your account. An uncached run normally makes one TTS request; retries and reruns can add calls. The config checks that the provider returned audio; it does not measure speech quality.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'The library opens at nine.'
providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      modelId: eleven_flash_v2_5
tests:
  - assert:
      - type: javascript
        value: |
          const audio = context.providerResponse?.audio;
          return typeof audio?.data === 'string' && audio.data.length > 0;
```

```sh
promptfoo eval --no-share
```

`--no-share` prevents automatic Cloud sharing. It does not disable local result storage, caching, exports, or ElevenLabs' own processing and retention. A fresh request may be billed.

## Setup

Create a scoped API key in [ElevenLabs Settings](https://elevenlabs.io/app/settings/api-keys), and set `ELEVENLABS_API_KEY` without writing it into the config or printing it. Check the current [pricing and plan limits](https://elevenlabs.io/pricing) for your account.

A custom `baseUrl` is a separate credential and data recipient. Do not point an ambient vendor key at an unverified endpoint.

## Capabilities

The ElevenLabs provider supports multiple capabilities:

### Text-to-Speech (TTS)

Generate speech with an account-accessible voice:

- `elevenlabs:tts:<voice_id>` - TTS with specified voice ID (e.g., `elevenlabs:tts:21m00Tcm4TlvDq8ikWAM` for Rachel)
- `elevenlabs:tts` - TTS with default voice

Use a voice ID from your [ElevenLabs voice list](https://elevenlabs.io/docs/api-reference/voices/search), not a display name such as `rachel`. Set it in the provider ID or `config.voiceId`; an explicit `voiceId` takes precedence. Voice availability depends on your account.

**Models available:**

- `eleven_flash_v2_5` - Flash v2.5; measure latency in your deployment
- `eleven_turbo_v2_5` - Deprecated low-latency model; prefer Flash v2.5 for new configurations
- `eleven_multilingual_v2` - Default model, suited to consistent long-form speech

[ElevenLabs scheduled monolingual and multilingual v1 for removal on July 9, 2026](https://elevenlabs.io/docs/changelog/2026/6/8). Legacy type values remain for compatible endpoints; use a current model for the native API.

**Example:**

```yaml
providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      modelId: eleven_flash_v2_5
      voiceSettings:
        stability: 0.5
        similarity_boost: 0.75
        speed: 1.0
```

### Speech-to-Text (STT)

Transcribe a recording, optionally requesting speaker diarization. The default is `scribe_v2`; [ElevenLabs scheduled Scribe v1 for removal on July 9, 2026](https://elevenlabs.io/docs/changelog/2026/6/8). The legacy `modelId: scribe_v1` remains configurable for compatible endpoints.

- `elevenlabs:stt` - Speech-to-text transcription

**Features:**

- Speaker diarization (speaker labels reported by the service)
- Word error rate (WER) calculation when a matching reference is supplied
- Multiple language support

**Example:**

```yaml
providers:
  - id: elevenlabs:stt
    config:
      modelId: scribe_v2
      diarization: true
      maxSpeakers: 3
```

### Conversational Agents

ElevenLabs [deprecated the `simulate-conversation` endpoint](https://api.elevenlabs.io/openapi.json) used by `elevenlabs:agents` and scheduled its removal for October 31, 2026. The adapter does not use the replacement `agent-testing/create` and `run-tests` APIs. Do not run it with production credentials: the adapter can create remote agent resources before the simulation fails. Use the current [ElevenLabs Agents APIs](https://elevenlabs.io/docs/agents-platform/overview) directly for supported testing workflows, with explicit authorization and cleanup.

### Supporting APIs

Additional audio processing capabilities:

- `elevenlabs:history` - Retrieve agent conversation history
- `elevenlabs:isolation` - Remove background noise from audio
- `elevenlabs:alignment` - Generate time-aligned subtitles

For `elevenlabs:history`, set `vars.conversationId: "*"` and provide `agentId` to list one page of conversations. Keep a non-wildcard prompt in the config so Promptfoo does not treat it as a file glob. Test variables support `limit` (page size, 1–100), `cursor`, and `startDate`/`endDate` (ISO dates or Unix seconds). The response includes `has_more` and `next_cursor`; pass the cursor to retrieve another page. An optional `status` filters the returned page locally (`completed` also matches `done`, and `in_progress` matches `in-progress`).

## Configuration Parameters

The speech providers accept these connection parameters; check the individual implementation for additional options:

| Parameter     | Description                                       |
| ------------- | ------------------------------------------------- |
| `apiKey`      | Your ElevenLabs API key                           |
| `apiKeyEnvar` | Environment variable containing the API key       |
| `baseUrl`     | Custom base URL for API (default: ElevenLabs API) |
| `timeout`     | Request timeout in milliseconds                   |
| `retries`     | Number of retry attempts for failed requests      |

For TTS and STT, set `config.cache: false` to disable response caching or `config.cacheTTL` to set its lifetime in seconds. The CLI flag `--no-cache` disables caching across the eval. Previously stored audio, transcripts, and metrics remain on disk.

### TTS-Specific Parameters

| Parameter                          | Description                                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `modelId`                          | TTS model (e.g., `eleven_flash_v2_5`)                                                        |
| `voiceId`                          | Voice ID (e.g., `21m00Tcm4TlvDq8ikWAM`)                                                      |
| `voiceSettings`                    | Voice customization (stability, similarity, style, speed)                                    |
| `outputFormat`                     | Audio format (e.g., `mp3_44100_128`, `pcm_44100`)                                            |
| `seed`                             | Best-effort repeatability for HTTP and WebSocket TTS; deterministic output is not guaranteed |
| `streaming`                        | Enable WebSocket streaming for low latency                                                   |
| `pronunciationRules`               | Custom pronunciation rules (creates a dictionary at init)                                    |
| `pronunciationDictionaryId`        | Apply an existing pronunciation dictionary by ID                                             |
| `pronunciationDictionaryVersionId` | Pin a dictionary version. If omitted, uncached requests use the latest version.              |

`ulaw_8000` returns raw 8 kHz μ-law audio with media type `audio/basic`. Saved files use the `.ulaw` extension.

### STT-Specific Parameters

| Parameter       | Description                                |
| --------------- | ------------------------------------------ |
| `modelId`       | STT model (default: `scribe_v2`)           |
| `language`      | ISO 639-1 language code (e.g., `en`, `es`) |
| `diarization`   | Enable speaker diarization                 |
| `maxSpeakers`   | Expected number of speakers (hint)         |
| `audioFormat`   | Input audio format                         |
| `calculateWER`  | Enable WER calculation (default: `false`)  |
| `referenceText` | Matching reference required for WER        |

### Agent-Specific Parameters

Legacy agent parameters are not a supported first-party simulation contract. In particular, do not rely on automatic agent creation, deletion, phone calls, or cascading from this adapter.

## Examples

### Text-to-Speech: Voice Comparison

To compare two voices, add a second account-accessible TTS provider to the quick-start config. One prompt and two providers make two hosted requests. Nonempty audio, cost, or latency checks do not establish pronunciation or listener preference.

### Speech-to-Text: Accuracy Testing

Use the [transcription accuracy guide](/docs/guides/evaluate-elevenlabs/#part-3-speech-to-text-accuracy) to provide a recording and matching reference transcript, set `calculateWER: true` and `referenceText`, then assert on the word error rate in `context.providerResponse.metadata.wer`.

### Conversational Agents: Evaluation

The former simulation example is archived because the first-party operation is unsupported. A generated summary or model-written text cannot establish that an agent or tool actually ran.

### Audio Processing: Pipeline

Run each stage as a separate eval and pass the saved results to the next stage:

1. Use `elevenlabs:isolation` with the original audio path in `vars.audioFile`. Save the returned audio to a file such as `audio/cleaned.mp3`.
2. Use `elevenlabs:stt` with `prompts: ['{{audioFile}}']` and `vars.audioFile: audio/cleaned.mp3`. Save the transcription text from the output.
3. Use `elevenlabs:alignment` with the cleaned audio path in `vars.audioFile` and the transcription in `vars.transcript` to generate time-aligned output.

## Advanced Features

### Pronunciation Dictionaries

Customize pronunciation for technical terms. Rules are uploaded as a PLS XML lexicon, and the generated dictionary version is applied to HTTP and streaming requests:

```yaml
providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      pronunciationRules:
        - word: 'API'
          pronunciation: 'A P I'
        - word: 'OAuth'
          phoneme: 'əʊɔːθ'
          alphabet: 'ipa'
```

### Voice Design

The `voiceDesign` and `voiceRemix` settings call legacy `/voice-generation` endpoints during provider setup. Create the voice through ElevenLabs’ `/text-to-voice` API instead, then supply its ID.

### LLM Cascading

The legacy agent simulation cannot validate a cascade. Configure and test fallback behavior through a supported Agents integration.

### Multi-voice Conversations

The archived simulation does not demonstrate a multi-voice conversation. Use a supported integration and verify each actual call or returned audio artifact.

### Phone Integration

The legacy provider is not a safe test harness for real phone calls. A supported phone integration requires explicit authorization, destination controls, billing review, and resource cleanup.

## Cost Tracking

Promptfoo reports estimated costs when the provider has enough usage information. Estimates use built-in rates and may differ from your bill; consult [ElevenLabs pricing](https://elevenlabs.io/pricing) for current plans and rates.

STT estimates require a known audio duration in the API response's `duration_ms` field. Responses without duration omit `cost`; they do not report free transcription. A `cost` assertion requires a reported cost, so omit it for native Scribe responses without duration.

For responses that include a cost estimate, apply a budget assertion:

```yaml
tests:
  - assert:
      - type: cost
        threshold: 0.50 # Max $0.50 per test
```

## Popular Voices

Common voice IDs and names:

| Name   | ID                   | Description        |
| ------ | -------------------- | ------------------ |
| Rachel | 21m00Tcm4TlvDq8ikWAM | Calm, clear female |
| Clyde  | 2EiwWnXFnvU5JabPnv8n | Warm male          |
| Drew   | 29vD33N1CtxCmqQRPOHJ | Well-rounded male  |
| Paul   | 5Q0t7uMcjvnagumLfvZi | Casual male        |
| Domi   | AZnzlk1XvdvUeBnXmlld | Energetic female   |
| Bella  | EXAVITQu4vr4xnSDxMaL | Expressive female  |
| Antoni | ErXwobaYiN019PkySvjV | Deep male          |
| Elli   | MF3mGyEYCl7XYWbV9V6O | Young female       |

## Common Workflows

### Voice Quality Testing

Listen to or independently measure the generated audio. A local assertion on audio presence, elapsed time, or estimated cost checks only that property; it does not establish voice quality.

### Transcription Accuracy Pipeline

Generate and save speech in a TTS eval, then pass the saved audio file path and configure both `calculateWER: true` and a matching `referenceText` in a separate STT eval. The [transcription pipeline guide](/docs/guides/evaluate-elevenlabs/#part-3-speech-to-text-accuracy) shows both configs and an assertion using `context.providerResponse.metadata.wer`.

### Agent Regression Testing

Agent regression tests require a supported first-party testing protocol. The legacy simulation configuration is archived.

## Best Practices

### 1. Choose the Right Model

- **Flash v2.5**: Select when it suits your application, then measure end-to-end latency
- **Turbo v2.5**: Keep for legacy comparisons; [ElevenLabs recommends Flash for new configurations](https://elevenlabs.io/docs/overview/models#deprecated-models)
- **Multilingual v2**: Use for non-English languages or when switching between languages

### 2. Optimize Voice Settings

**For natural conversation:**

```yaml
voiceSettings:
  stability: 0.5 # More variation
  similarity_boost: 0.75
  speed: 1.0
```

**For consistent narration:**

```yaml
voiceSettings:
  stability: 0.8 # Less variation
  similarity_boost: 0.85
  speed: 0.95
```

**For expressiveness:**

```yaml
voiceSettings:
  stability: 0.3 # High variation
  similarity_boost: 0.5
  style: 0.8 # Amplify style
  speed: 1.1
```

### 3. Cost Optimization

**Use caching for repeated phrases:**

```yaml
providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      cache: true
      cacheTTL: 86400 # 24 hours
```

**Test with shorter prompts during development:**

```yaml
prompts:
  - '{{shortPrompt}}'
providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
tests:
  - vars:
      shortPrompt: 'Test'
```

### 4. Agent Testing Strategy

Use supported, authorized Agents test endpoints. Keep any created agent, tool, and external-call inventory separate from the assertion result.

### 5. Audio Quality Assurance

**Always test on target platforms:**

```yaml
providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      outputFormat: mp3_44100_128 # Good for web
      # outputFormat: pcm_44100      # Better for phone systems
      # outputFormat: mp3_22050_32   # Smaller files for mobile
```

**Test with diverse content:**

```yaml
prompts:
  # Numbers and dates
  - 'Your appointment is on March 15th at 3:30 PM. Confirmation number: 4829.'

  # Technical terms
  - 'The API returns a JSON response with OAuth2 authentication tokens.'

  # Multi-language
  - 'Bonjour! Welcome to our multilingual support.'

  # Edge cases
  - 'Hello... um... can you hear me? Testing, 1, 2, 3.'
```

### 6. Monitoring and Observability

**Check TTS latency, estimated cost, and audio metadata:**

```yaml
prompts:
  - 'Check the generated audio format and size.'

providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      modelId: eleven_flash_v2_5
      outputFormat: pcm_16000

tests:
  - assert:
      # Latency thresholds
      - type: latency
        threshold: 2000

      # Cost budgets
      - type: cost
        threshold: 0.50

      # Audio metadata
      - type: javascript
        value: |
          const response = context.providerResponse;
          return response.audio?.format === 'pcm'
            && Number.isFinite(response.metadata?.audioSize)
            && response.metadata.audioSize > 0;
```

**Use labels for organized results:**

```yaml
providers:
  - label: v1-baseline
    id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      modelId: eleven_flash_v2_5

  - label: v2-improved
    id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      modelId: eleven_flash_v2_5
      voiceSettings:
        stability: 0.6 # Tweaked setting
```

## Troubleshooting

### API Key Issues

**Error: `ELEVENLABS_API_KEY environment variable is not set`**

Solution: Ensure your API key is properly set:

```sh
# Check if key is set
node -p "process.env.ELEVENLABS_API_KEY ? 'ELEVENLABS_API_KEY is set' : 'ELEVENLABS_API_KEY is missing'"

# Set it if missing
export ELEVENLABS_API_KEY=your_key_here

# Or add to your shell profile
echo 'export ELEVENLABS_API_KEY=your_key' >> ~/.zshrc
source ~/.zshrc
```

### Authentication Errors

**Error: `401 Unauthorized`**

Solution: Verify your API key is valid:

```sh
# Test API key directly
curl -H "xi-api-key: $ELEVENLABS_API_KEY" https://api.elevenlabs.io/v1/voices
```

If this fails, regenerate your API key at [ElevenLabs Settings](https://elevenlabs.io/app/settings/api-keys).

### Rate Limiting

**Error: `429 Too Many Requests`**

Solution: Add retry logic and respect rate limits:

```yaml
providers:
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
    config:
      retries: 3 # Retry failed requests
      timeout: 30000 # Allow time for retries
```

For high-volume testing, consider:

- Spreading tests over time
- Upgrading to a paid plan
- Using caching to avoid redundant requests

### Audio File Issues

**Error: `Failed to read audio file` or `Unsupported audio format`**

Solution: Ensure audio files are accessible and in supported formats:

```yaml
providers:
  - id: elevenlabs:stt
    config:
      audioFormat: mp3 # Supported: mp3, wav, flac, ogg, webm, m4a
```

Verify file exists:

```sh
ls -lh /path/to/audio.mp3
file /path/to/audio.mp3
```

### Agent Conversation Timeouts

The legacy simulation route is unsupported; increasing timeouts or turn limits will not make it a valid first-party operation.

### Memory Issues with Large Evals

**Error: `JavaScript heap out of memory`**

Solution: Increase Node.js memory:

```sh
export NODE_OPTIONS="--max-old-space-size=4096"
promptfoo eval --no-share
```

Or run fewer concurrent tests:

```sh
promptfoo eval --no-share --max-concurrency 2
```

### Voice Not Found

**Error: `Voice ID not found`**

Solution: Use a voice ID (voice names are not resolved):

```yaml
providers:
  # Use the official voice ID from your voice library
  - id: elevenlabs:tts:21m00Tcm4TlvDq8ikWAM
```

List available voices:

```sh
curl -H "xi-api-key: $ELEVENLABS_API_KEY" https://api.elevenlabs.io/v1/voices
```

### Cost Tracking Inaccuracies

**Issue: Cost estimates don't match billing**

Solution: Cost tracking is estimated based on:

- TTS: Character count × model rate
- STT: Known audio duration × per-minute rate; omitted when duration is unavailable

For exact costs, check your [ElevenLabs billing dashboard](https://elevenlabs.io/app/usage).

## Examples

Example directories (check the current status in each README):

- [TTS Basic](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-elevenlabs/tts) - Simple voice generation
- [TTS Advanced](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-elevenlabs/tts-advanced) - Archived advanced workflows
- [STT](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-elevenlabs/stt) - Transcription with diarization
- [Agents Basic](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-elevenlabs/agents) - Archived simulation workflow

## Learn More

### Promptfoo Resources

- [Evaluating ElevenLabs voice AI](/docs/guides/evaluate-elevenlabs/) - Step-by-step tutorial

### ElevenLabs Resources

- [ElevenLabs API Documentation](https://elevenlabs.io/docs/introduction)
- [Voice Library](https://elevenlabs.io/voice-library) - Browse and preview voices
- [Conversational AI Docs](https://elevenlabs.io/docs/conversational-ai) - Agent setup guide
- [Pricing](https://elevenlabs.io/pricing) - Plan comparison
- [Status Page](https://status.elevenlabs.io/) - API status and incidents
