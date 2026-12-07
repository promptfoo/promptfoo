# openai-audio (OpenAI Audio Input and Output)

The config submits two bundled recordings to two OpenAI Chat audio targets. That expands to four logical target attempts and up to four additional model-rubric grading attempts. One target requests text and audio output; the other requests text only. The rubric can receive the target answer and, depending on the output path, audio material. Generated or uploaded media and evaluation artifacts may be retained separately from Cloud sharing.

## Audio inputs and evaluation

```bash
npx promptfoo@latest init --example openai-audio
cd openai-audio
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

The recordings are historical speech clips. Verify their provenance and permitted use before uploading or redistributing them; a filename does not establish rights. For a bounded trial, replace them with one user-owned synthetic WAV or MP3 and one currently available audio-capable target, use a local check suited to the expected transcript or format, and disable sharing if appropriate. Audio output should be checked for declared format and container separately from transcript quality. Do not infer transcription accuracy, speaker identity, or historical correctness from a rubric pass alone.
