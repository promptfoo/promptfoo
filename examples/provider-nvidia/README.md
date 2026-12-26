# provider-nvidia (NVIDIA NIM)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-nvidia
cd provider-nvidia
```

## Usage

Set your `NVIDIA_API_KEY` environment variable. You can get a key from [build.nvidia.com](https://build.nvidia.com) — sign in, open any model card, and click **Get API Key**.

Then run:

```bash
promptfoo eval
```

View the results with `promptfoo view`.

## What this example does

Compares three models hosted on NVIDIA NIM (Gemma 3 12B, Nemotron 3.5 Super VL 120B A12B, Qwen4 35B A3B) on a short summarisation task with deterministic `icontains` and `icontains-any` assertions, so the example runs end-to-end with only `NVIDIA_API_KEY` set.

Nemotron uses its model-specific sampling settings and disables reasoning for this short task through `config.passthrough.chat_template_kwargs.enable_thinking`. If you enable reasoning, increase `max_tokens` to allow both reasoning and the final answer; NVIDIA's [hosted example](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b) uses 16384.

See [docs/providers/nvidia.md](../../site/docs/providers/nvidia.md) for the full provider reference.
