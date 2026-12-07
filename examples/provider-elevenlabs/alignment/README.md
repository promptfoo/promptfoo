# provider-elevenlabs/alignment (ElevenLabs forced alignment)

The checked-in config submits one owned recording and matching transcript to ElevenLabs. A local assertion checks that returned metadata reports at least one word; it does not measure transcript accuracy or timestamp precision.

## Inspect and evaluate alignment

Retrieve the released copy for separate inspection:

```bash
npx promptfoo@latest init --example provider-elevenlabs/alignment
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Sample provenance, format support, and live compatibility have not been verified. Do not evaluate that released copy as the checked-in example.

Place a recording you own at `examples/provider-elevenlabs/alignment/audio/user-owned.wav`, update `tests[0].vars.transcript` to match, and set `ELEVENLABS_API_KEY` privately. Review the recipient, upload charges, and retention, then complete the [checkout setup](../../README.md#run-the-checked-in-version) and run from the repository root:

```bash
npm run local -- eval -c examples/provider-elevenlabs/alignment/promptfooconfig.yaml --no-share --no-cache --no-write
```

The checked-in helper resolves audio relative to the example directory. The selected row submits the recording and transcript once before retries. The provider does not report measured duration-based cost; the flags do not disable CLI telemetry or vendor retention. See the [forced-alignment API](https://elevenlabs.io/docs/api-reference/forced-alignment/create).
