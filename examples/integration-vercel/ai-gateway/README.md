# integration-vercel/ai-gateway (Vercel AI Gateway Comparison)

Route three configured model targets through Vercel AI Gateway on three authored questions. Vercel and the selected upstream hosting provider may receive prompts and settings. The nine nominal target calls are checked with local keyword and finish-reason assertions; those checks do not establish factual accuracy or model quality.

## Configure the Vercel AI Gateway

```bash
npx promptfoo@latest init --example integration-vercel/ai-gateway
cd integration-vercel/ai-gateway
export VERCEL_AI_GATEWAY_API_KEY=your-scoped-key
npx promptfoo@latest eval --no-share
```

Verify current upstream model availability, routing and price before running. Local evaluation records may retain prompts and outputs.
