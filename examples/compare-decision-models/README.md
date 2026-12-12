# compare-decision-models (Compare Support Ticket Routing)

Route three tickets to billing, shipping, or returns. The [HTTP provider](https://www.promptfoo.dev/docs/providers/http/) extracts a queue from each response so one exact-match assertion grades all four models.

## Run the comparison

Set credentials for the services you want to call directly.

- [SubQ Snap](https://docs.subq.ai/markdown/endpoints/decisions-api.md) uses `SUBQ_API_KEY` for multiple-choice decisions.
- [Clairic](https://developers.cloudflare.com/workers-ai/models/clairic/) and [Clairic Flash](https://developers.cloudflare.com/workers-ai/models/clairic-flash/) use `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with Workers AI access for enum predictions.
- [ScaleDown Toolcall](https://docs.scaledown.ai/api-reference/toolcall) uses `SCALEDOWN_API_KEY`. The eval reads the proposed function arguments without running the function.

```bash
npx promptfoo@latest init --example compare-decision-models
cd compare-decision-models
npx promptfoo@latest eval --filter-providers Cloudflare
```

Omit the filter to run all four models (12 requests). To add a case, set `ticket` and `expected` in `promptfooconfig.yaml`. Only the ticket goes to the models.
