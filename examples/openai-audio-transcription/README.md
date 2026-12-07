# openai-audio-transcription (OpenAI audio transcription)

The checked-in default has one transcription target and one local nonblank-text assertion. It does not compare the transcript with a reference or measure transcription accuracy.

## Inspect and test transcription

To retrieve a released copy for separate inspection:

```bash
npx promptfoo@latest init --example openai-audio-transcription
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not assume the sample’s provenance, route availability, or live compatibility has been verified, and do not evaluate that released copy as the checked-in example.

For the checked-in version, set `tests[0].vars.audio_file` in the config to the **absolute path** of a short recording you own, and set `OPENAI_API_KEY` privately. The transcription adapter reads the path relative to the CLI working directory if it is not absolute. Review the intended OpenAI destination and audio billing, then complete the [checkout setup](../README.md#run-the-checked-in-version) and run from the repository root:

```bash
npm run local -- eval -c examples/openai-audio-transcription/promptfooconfig.yaml --no-share --no-cache --no-write
```

This selects one multipart upload and no hosted grader before retries. Multipart uploads are not cached, so reruns can incur charges. Usage and cost may be unavailable; missing values do not mean zero. The flags do not change OpenAI’s retention practices or disable CLI telemetry.
