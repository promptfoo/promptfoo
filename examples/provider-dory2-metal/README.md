# provider-dory2-metal (Loop Count Against Accuracy on Apple Silicon)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-dory2-metal
cd provider-dory2-metal
```

NVIDIA's Nemotron-Labs-Dory2.0-4B runs its middle layers one to four times for every token. More loops cost time and may give better answers. This example asks the same questions with one, two and four loops, so you can see which count your own task needs.

The model runs locally on a Mac with Apple silicon in [dory2-metal](https://github.com/maralski/dory2-metal), an open-source server with an OpenAI-compatible API. Promptfoo reaches it through the [`openai` provider](https://www.promptfoo.dev/docs/providers/openai/) with `apiBaseUrl`, and the loop count is part of the model name: `dory2-4b-k1` to `dory2-4b-k4`.

## Setup

Use a Mac with Apple silicon running macOS 14 or later. Allow 13 GB of free disk space during installation.

```bash
brew install maralski/tap/dory2-metal
dory pull    # downloads 8.2 GB, keeps 4 GB
dory serve   # listens on http://127.0.0.1:8427
```

No API key is needed. Leave the server running and open a second terminal in the example directory.

## Usage

Run requests sequentially because the server handles one at a time. The eval checks the final word against each expected answer and reports latency for each loop count.

```bash
npx promptfoo@latest eval -j 1 --no-cache
npx promptfoo@latest view
```

Compare the pass rate and latency across the three settings. Try questions from your own task before choosing a loop count. Keep answers as whole-number strings or adapt the regex to your answer format.
