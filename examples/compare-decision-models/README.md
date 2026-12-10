# compare-decision-models (Compare Support Ticket Routing)

Compare how four models route the same three synthetic tickets. Each request goes directly to
the model developer's API. The [HTTP provider](https://www.promptfoo.dev/docs/providers/http/)
converts each response to one queue name so a single exact-match assertion can grade all four.

| Model                                                                                                                                                                      | How it selects a queue                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [SubQ Snap](https://docs.subq.ai/markdown/endpoints/decisions-api.md)                                                                                                      | Answers a multiple-choice question.                                                     |
| [Cloudflare Clairic](https://developers.cloudflare.com/workers-ai/models/clairic/) and [Clairic Flash](https://developers.cloudflare.com/workers-ai/models/clairic-flash/) | Predict a required enum field.                                                          |
| [ScaleDown Toolcall](https://docs.scaledown.ai/api-reference/toolcall)                                                                                                     | Fills the queue argument of a proposed function call. The eval never runs the function. |

## Run the comparison

```bash
npx promptfoo@latest init --example compare-decision-models
cd compare-decision-models
```

Set the credentials for the models you plan to run in your shell.

- SubQ uses `SUBQ_API_KEY`.
- Cloudflare uses `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with Workers AI access.
- ScaleDown uses `SCALEDOWN_API_KEY` in the `x-api-key` header.

Run all four providers for 12 requests, or filter by label to try one service.

```bash
npx promptfoo@latest eval --no-cache
npx promptfoo@latest eval --no-cache --filter-providers 'Cloudflare'
```

## Adapt the tickets

Add a test to `promptfooconfig.yaml` with the customer's message in `ticket` and the correct queue
in `expected`. Only the message goes to the providers. Include cases with overlapping words, such
as a customer who mentions delivery but wants to exchange an item. For a different set of queues,
update SubQ's `criteria` and the shared `&queues` list.
