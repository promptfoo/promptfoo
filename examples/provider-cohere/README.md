# provider-cohere (Cohere)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-cohere
cd provider-cohere
```

## Usage

To get started, set your COHERE_API_KEY environment variable.

The starter uses Command A for text generation and Embed v3 for similarity grading. It does not require managed web search, which [Cohere deprecated for new integrations](https://docs.cohere.com/docs/deprecations).

Next, edit promptfooconfig.yaml.

Then run:

```bash
promptfoo eval
```

Or

```bash
promptfoo eval -c complex_config.yaml
```

Afterwards, you can view the results by running `promptfoo view`

## Compare audio transcriptions

Set `COHERE_API_KEY` and choose a local recording of speech that you can share with Cohere.
The example uploads the recording once to Transcribe 2 and once to Transcribe 2 Nano. It checks
that both transcripts contain text and that each word has a start and end time.

```bash
export COHERE_AUDIO_FILE=/path/to/recording.wav
npx promptfoo@latest eval -c transcription.yaml
```

Use a FLAC, MP3, MPEG, MPGA, OGG, or WAV file up to 25 MB. If you know the expected transcript,
add an `icontains` assertion with a phrase from your recording to check accuracy.
