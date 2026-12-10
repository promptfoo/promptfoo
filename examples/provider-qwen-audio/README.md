# provider-qwen-audio (Qwen speech evaluation)

Compare ASR Flash and [Filetrans](https://www.alibabacloud.com/help/en/model-studio/qwen-audio-asr-filetrans-http-api) on the same [sample recording](https://www.alibabacloud.com/help/en/model-studio/non-realtime-speech-recognition-user-guide). Both transcripts must include the report name and deadline.

## Run the comparison

Set `DASHSCOPE_WORKSPACE_ID` and `DASHSCOPE_API_KEY` for the same **Singapore** workspace in Alibaba Cloud Model Studio. Each eval makes two billable model calls.

```sh
npx promptfoo@latest init --example provider-qwen-audio
cd provider-qwen-audio
npx promptfoo@latest eval --no-cache
```

To try another recording, change `vars.audio` and the expected phrases in `promptfooconfig.yaml`. Use a public HTTPS URL for a 16 kHz mono WAV up to five minutes long. Results include the URL and transcript, so avoid private links.

## Check speech synthesis

```sh
npx promptfoo@latest eval -c promptfooconfig.tts.yaml --no-cache
```

[TTS Next](https://www.alibabacloud.com/help/en/model-studio/audio-generation-api) speaks a train announcement and ASR Flash transcribes it. The score measures whether the destination and platform survive both steps.

The provider reports recognition tokens when available. Cancelling or reaching the ten-minute timeout stops polling. Submitted jobs may still incur charges.
