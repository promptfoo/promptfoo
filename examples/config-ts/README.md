# config-ts (TypeScript Configuration Example)

These trusted TypeScript configuration files run code on the host while loading. The basic file uses an OpenAI chat target; the schema variant also includes a Google target. Each service receives its selected prompts and any tool or schema context. Review model availability and schema support before a paid run.

## Review the TypeScript configuration

```bash
npx promptfoo@latest init --example config-ts
cd config-ts
npm install
```

Use the project's configured TypeScript loader, for example `NODE_OPTIONS="--import tsx" npx --no-install promptfoo eval -c promptfooconfig.ts --no-share`, with a reviewed local installation. Node's native TypeScript support varies by version and syntax; it is incorrect to say all supported Node versions require an external loader. A generated Zod schema and a provider's strict mode do not prove all responses match it; inspect parsed results, validation failures, and grader errors. Do not load untrusted `.ts` config files.
