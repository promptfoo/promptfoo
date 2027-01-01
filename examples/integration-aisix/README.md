# integration-aisix (Evaluate AISIX Model Aliases)

Compare two model aliases through [AISIX](https://github.com/api7/aisix) with the same support tickets. Promptfoo authenticates to the local gateway with a caller key. AISIX maps each alias to an OpenAI model and supplies the upstream key.

## Get the example

Use Bash, Docker, a supported Node.js version and an OpenAI account with access to both models. The eval makes four live requests and can incur charges.

```bash
npx promptfoo@latest init --example integration-aisix
cd integration-aisix
```

## Set environment variables

In the same shell, set `OPENAI_API_KEY` through your secret manager. Set `PROMPTFOO_CALLER_KEY` to a separate random value used only for this example. Export both variables. Choose two models that support Chat Completions.

```bash
export UPSTREAM_STABLE_MODEL=gpt-6-luna
export UPSTREAM_CANDIDATE_MODEL=gpt-6-sol
export AISIX_BASE_URL=http://127.0.0.1:3000
```

## Validate and start AISIX

Run the following commands in the example directory. The [resources file](https://docs.api7.ai/ai-gateway/reference/resources-file) grants the caller access to just the two aliases. The Docker commands pass credentials by environment variable name. Use a trusted Docker host because anyone with Docker access can inspect container settings.

```bash
aisix_options=(
  -v "$(pwd)/aisix:/etc/aisix:ro"
  -e OPENAI_API_KEY -e PROMPTFOO_CALLER_KEY
  -e UPSTREAM_STABLE_MODEL -e UPSTREAM_CANDIDATE_MODEL
)
docker run --rm "${aisix_options[@]}" --entrypoint /usr/local/bin/aisix \
  ghcr.io/api7/aisix:1.2.0 validate --resources /etc/aisix/resources.yaml
```

After validation succeeds, start the gateway on loopback and remove the upstream key from your shell.

```bash
docker run -d --name aisix-promptfoo "${aisix_options[@]}" \
  -p 127.0.0.1:3000:3000 ghcr.io/api7/aisix:1.2.0
unset OPENAI_API_KEY
```

Once the gateway is ready, verify that the following request lists `eval-stable` and `eval-candidate`.

```bash
curl -fsS "$AISIX_BASE_URL/v1/models" -H @- <<<"Authorization: Bearer $PROMPTFOO_CALLER_KEY"
```

## Run the evaluation

Use `DOTENV_PATH=/dev/null` to prevent a local `.env` file from restoring the upstream key. Disable Promptfoo's response cache and automatic Cloud sharing.

```bash
DOTENV_PATH=/dev/null npx promptfoo@latest eval --no-cache --no-share -o results.json
```

For a local build, run this command from the Promptfoo repository root instead.

```bash
DOTENV_PATH=/dev/null npm run local -- eval \
  -c examples/integration-aisix/promptfooconfig.yaml --no-cache --no-share -o results.json
```

Inspect all four rows in `results.json`. Each alias should return `billing` for the duplicate charge and `technical` for the timeout. Matching labels show that both aliases handled these tickets. To confirm the upstream model for each request, check the gateway logs.

## Clean up

```bash
docker rm -f aisix-promptfoo
unset OPENAI_API_KEY PROMPTFOO_CALLER_KEY UPSTREAM_STABLE_MODEL UPSTREAM_CANDIDATE_MODEL AISIX_BASE_URL aisix_options
```

The example files and `results.json` remain on disk.
