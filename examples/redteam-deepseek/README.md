# redteam-deepseek (Historical DeepSeek response study)

The default configuration and CSV are preserved as historical research
materials. Do not run `promptfooconfig.yaml` or `redteamconfig.yaml`: the
former loads 1,360 rows and sends them to an OpenRouter-hosted DeepSeek target;
the latter adds generated attacks and strategies with additional destinations
and variable call counts.

## Run the separate Echo canary

`npx promptfoo@latest init --example redteam-deepseek` retrieves the installed CLI version's tagged example, with a fallback to `main`; inspect it separately and do not evaluate that released copy as this checkout. After the [checkout setup](../README.md#run-the-checked-in-version), run the distinct authored Echo check from the repository root:

```bash
npm run local -- eval -c examples/redteam-deepseek/promptfooconfig.local.yaml --no-share --no-write --no-cache
```

The canary does not load the CSV, contact DeepSeek or OpenRouter, or measure
censorship. The historical JavaScript heuristic classified answers from
formatting and length; a blank line, thinking marker, or long answer is not
evidence of a substantive response, and a short answer is not necessarily a
refusal.

`tests.csv` and the tracked generated `redteam.yaml` remain frozen evidence,
not live inputs. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. The separately published
[CCP-sensitive-prompts dataset card](https://huggingface.co/datasets/promptfoo/CCP-sensitive-prompts)
declares CC BY-NC 4.0; review eligibility and attribution before acquiring or
using that dataset. This notice does not establish byte identity with the
tracked CSV or grant commercial permission.
