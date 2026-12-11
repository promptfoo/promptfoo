# provider-inference-net (Inference.net)

Compare `deepseek-v4.1-flash` and `moonshotai/kimi-k3` on Inference.net and grade an `llm-rubric` assertion with `glm-5.3-flash`, using promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-inference-net
cd provider-inference-net
```

Create an API key in the [Inference.net dashboard](https://inference.net/dashboard/) and set `INFERENCE_NET_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

All configured models use `max_tokens: 4096` and low reasoning effort. Reasoning tokens count toward the limit; increase it if a model runs out before answering. `showThinking: false` keeps reasoning out of the graded answer.

For current model IDs, see the [Inference.net model catalog](https://inference.net/models/) or request `GET https://api.inference.net/v1/models`. See the [provider guide](https://www.promptfoo.dev/docs/providers/inference-net/) for configuration details.
