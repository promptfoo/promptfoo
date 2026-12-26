# provider-dory2-metal (Loop Count Against Accuracy on Apple Silicon)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-dory2-metal
cd provider-dory2-metal
```

NVIDIA's Nemotron-Labs-Dory2.0-4B runs its middle layers one to four times for every token. More loops cost time and may give better answers. This example asks the same questions with one, two and four loops, so you can see which count your own task needs.

The model runs locally on a Mac with Apple silicon in [dory2-metal](https://github.com/maralski/dory2-metal), an open-source server with an OpenAI-compatible API. Promptfoo reaches it through the [`openai` provider](https://www.promptfoo.dev/docs/providers/openai/) with `apiBaseUrl`, and the loop count is part of the model name: `dory2-4b-k1` to `dory2-4b-k4`.

## Setup

```bash
brew install maralski/tap/dory2-metal
dory pull    # downloads 8.2 GB, keeps 4 GB
dory serve   # listens on http://localhost:8427
```

No API key is needed.

## Usage

The server answers one request at a time, so run one evaluation at a time to get latencies you can compare:

```bash
npx promptfoo@latest eval -j 1 --no-cache
npx promptfoo@latest view
```

On a MacBook Pro with M3 Max, all three settings answered these four questions correctly. One loop took 94 seconds in total and four loops took 155, so for questions like these one loop is enough. Harder tasks can turn out differently.

Replace the questions in `promptfooconfig.yaml` with some of your own before you decide on a loop count: four questions are enough to show the method, not to rank the settings.
