# provider-flowspeech (FlowSpeech Text-to-Speech)

Evaluate audio generation through a custom JavaScript provider using FlowSpeech's current job API. The example submits one recording, polls for completion, downloads WAV audio, and checks audio presence, response metadata, usage and latency. These checks do not judge pronunciation or voice quality.

## Run the example

```sh
npx promptfoo@latest init --example provider-flowspeech
cd provider-flowspeech
export FLOWSPEECH_API_KEY=your_api_key
npx promptfoo@latest eval --no-cache --max-concurrency 1 -o results.json
```

API access requires an eligible paid FlowSpeech subscription. FlowSpeech reserves credits when it accepts a job. It charges for a completed recording and releases the reservation on failure or cancellation. See the [official API guide](https://flowspeech.io/docs/public-api) for setup and current limits. The old `/api/ai/text-to-speech` endpoint is retired; this example uses `/api/v1/tts/jobs`.

Set `voiceName` and `timeoutMs` in the provider config. This minimal example supports one speaker. It polls no faster than five seconds and honors a longer numeric `Retry-After`. It surfaces HTTP and terminal job errors and disables scheduler retries, including after a polling or download HTTP 429, to avoid submitting another paid job.

To recover a lost response or failed download, copy the affected result's `response.metadata.requestId` from `results.json` into the provider's `config.requestId`. Run the `eval` command above again with only that test and the original text and voice.

By default, `promptfoo retry <evalId>` and `promptfoo eval --retry-errors` use the saved configuration. They ignore a request ID added to the YAML after the error and can start another paid recording.

If you may stop the process before it writes `results.json`, generate and save a UUID before running the example and set `config.requestId` to it. Remove the override for new recordings so each gets a fresh ID.

Stopping or timing out stops local polling; it does not cancel the server job. Inspect that job before starting another recording. The provider sends credentials only to the API and downloads the result without an authorization header. Use non-sensitive text. Anyone with the FlowSpeech result link can download the recording.

Inspect `results.json` for per-test success, score, errors and `metadata.usage`. Usage is measured in FlowSpeech credits, not dollars; this example does not report credits as monetary cost or LLM tokens. Query the separate quota endpoint when you need the account's available balance.

The exported `response.audio` can contain a `blobRef` to stored audio. To include the recording in the JSON file, set `PROMPTFOO_INLINE_MEDIA=true` before running the eval. Use this setting with `--no-write` to avoid a storage error after a paid recording completes. Treat the JSON file like the recording itself.
