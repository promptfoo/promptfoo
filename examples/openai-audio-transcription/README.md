# openai-audio-transcription (OpenAI Audio Transcription Example)

Transcribe the included Moon landing recording with GPT Transcribe and test whether it recognizes the quoted words.

To copy the example into another project:

```bash
npx promptfoo@latest init --example openai-audio-transcription
```

In the generated directory, replace `sample-audio.mp3` with the [original recording](https://github.com/promptfoo/promptfoo/raw/main/examples/openai-audio-transcription/sample-audio.mp3) if your CLI downloads it as text. Set `OPENAI_API_KEY` and run `npx promptfoo eval` there. The commands below use the local build from the Promptfoo repository root.

## Run the example

From the repository root:

```bash
export OPENAI_API_KEY=your-key-here
npm run local -- eval -c examples/openai-audio-transcription/promptfooconfig.yaml --no-cache -o transcription-results.json
```

Review the exported results for transcription text, assertion scores, detected languages, and cost when the API returns enough usage information.

## Audio Files

`sample-audio.mp3` contains Neil Armstrong's Moon landing quote. To test another recording, change `audio_file` and the assertions in `promptfooconfig.yaml`. Use an absolute path or a path relative to the configuration directory. Supported formats include MP3, MP4, MPEG, MPGA, M4A, WAV, and WebM.

## Configuration

- `languages` lists expected input languages, such as `[en, fr]`.
- `keywords` provides literal terms such as names.
- `prompt` provides context about the recording.

OpenAI is [retiring Whisper and GPT-4o transcription models](https://developers.openai.com/api/docs/deprecations) by February 26, 2027. GPT Transcribe does not supply their word timestamps or speaker labels. If your assertions depend on these fields, choose a model that explicitly supports them.

## Documentation

- [OpenAI transcription guide](https://developers.openai.com/api/docs/guides/speech-to-text)
- [promptfoo OpenAI Provider Documentation](https://promptfoo.dev/docs/providers/openai)
