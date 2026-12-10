# provider-qwen-audio (Qwen Audio 3.1 speech evaluation)

Compare two ways to transcribe the same recording, or check how well a spoken announcement survives synthesis and transcription. The [custom JavaScript provider](https://www.promptfoo.dev/docs/providers/custom-api/) calls Alibaba Cloud Model Studio directly.

## Compare ASR Flash and Filetrans

Set `DASHSCOPE_WORKSPACE_ID` and `DASHSCOPE_API_KEY` in your shell for the same **Singapore** workspace. Each evaluation uses two billable model calls. The default example sends the public sample URL from [Alibaba’s speech recognition guide](https://www.alibabacloud.com/help/en/model-studio/non-realtime-speech-recognition-user-guide) to both models.

```sh
npx promptfoo@latest init --example provider-qwen-audio
cd provider-qwen-audio
npx promptfoo@latest eval --no-cache
```

ASR Flash returns the transcript directly. [Filetrans](https://www.alibabacloud.com/help/en/model-studio/qwen-audio-asr-filetrans-http-api) submits a job, polls its status, and downloads the transcript from Alibaba Cloud OSS. The assertions check whether each model captures the requested report and its deadline.

To compare your own recording, change `vars.audio` and the expected phrases in `promptfooconfig.yaml`. Use a public HTTPS link to a 16 kHz mono WAV up to five minutes long. Promptfoo includes the input URL and transcript in evaluation results. Use a recording you can share and avoid links with private access tokens.

## Check speech synthesis

```sh
npx promptfoo@latest eval -c promptfooconfig.tts.yaml --no-cache
```

[Qwen Audio TTS Next](https://www.alibabacloud.com/help/en/model-studio/audio-generation-api) creates a spoken announcement. The provider sends the temporary WAV link to ASR Flash in the same workspace and returns the transcript. The assertions check the destination and platform. A mismatch can come from either model. The score measures word recovery and does not assess voice quality.

The provider reports recognition tokens when available. Synthesis charges are separate. Each test has a ten-minute local deadline. Cancelling the evaluation stops polling, but a submitted job can still finish and incur charges.
