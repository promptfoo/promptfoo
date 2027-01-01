# loom-document-search (Loom Document Search)

Check that a document search cites the requested namespace when the same note is indexed in two namespaces. Promptfoo compares the full list of source URLs from [Loom](https://github.com/ClickHouse/loom) with the one expected citation. No model key is required.

## Prepare the fixture

Use an authenticated test deployment of Loom v1.3.0 with local embeddings. Start with empty test namespaces so each search has exactly one match. Export the following environment variables in the shell where you plan to run the eval.

- `LOOM_BASE_URL` to the trusted HTTPS origin of your test deployment without a trailing slash
- `LOOM_ORG` to the org used for the test
- `LOOM_WRITER_TOKEN` to a writer token covering `team-handbook` and `second-handbook`
- `LOOM_VIEWER_TOKEN` to a viewer token covering both test namespaces

Save the same synthetic note to each namespace with a distinct source URL. This uses `curl` and `jq`. Load both notes before searching. If you searched an empty namespace first, Loom can cache its empty search statistics for five minutes by default. Wait for that cache to expire before rerunning the eval.

```sh
for namespace in team-handbook second-handbook; do
  jq -n --arg org "$LOOM_ORG" --arg namespace "$namespace" \
    '{
      org: $org,
      namespace: $namespace,
      source_uri: ("https://example.com/" + $namespace + "/emberglass"),
      title: "Emberglass release freeze",
      content: "The Emberglass release freeze starts Tuesday at 18:00 UTC."
    }' |
    curl -fsS "$LOOM_BASE_URL/v1/knowledge.upsert" \
      -H "Authorization: Bearer $LOOM_WRITER_TOKEN" \
      -H "Content-Type: application/json" \
      --data-binary @- > /dev/null || exit 1
done
unset LOOM_WRITER_TOKEN
```

## Run the eval

```sh
npx promptfoo@latest init --example loom-document-search
cd loom-document-search
npx promptfoo@latest eval --no-cache --no-share
```

Expect two passes. With `namespace_scope: this`, each search should cite only the source URL in the requested namespace.
