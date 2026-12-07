# provider-amazon-sagemaker (Amazon SageMaker AI)

Invoke an existing Amazon SageMaker AI endpoint through Promptfoo. The example includes separate configurations for JumpStart, Hugging Face, OpenAI-compatible payloads, embeddings, transforms, and comparisons; endpoint names and model labels are placeholders, not deployed resources.

## Prerequisites

`npx promptfoo@latest init --example provider-amazon-sagemaker` tries the installed version’s tag, then `main`; it does not copy this checkout. Use the repository's reviewed Node dependencies, including `@aws-sdk/client-sagemaker-runtime`, and run the source CLI from the repository root.

Configure an AWS identity authorized to invoke your endpoint, using the supported SDK credential chain or explicit provider configuration, and select the correct region. Static `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` variables are one option, not a requirement. Avoid embedding credentials in YAML: resolved configuration and results can be stored locally.

## Running the Examples

Replace the placeholder endpoint and verify its model-specific request and response schema before running a selected config:

```bash
npm run local -- eval -c examples/provider-amazon-sagemaker/promptfooconfig.jumpstart.yaml --no-cache --no-share
```

That config has three prompts and three test rows, for nine endpoint invocations in an uncached run, with no assertions or judge. One prompt does not use the test variable and is repeated. Other configs have different matrices and may add embedding or grading requests. AWS receives the prompt or embedding input; the endpoint's own model and logging configuration determine further handling. Endpoint uptime and invocation or deployment charges are separate from Promptfoo.

## Transform Functions

Transforms execute trusted local JavaScript before invocation. The prompt-transform context exposes `vars`, `prompt`, and a generated `uuid`; it does not contain the provider config. For example, an inline transform can return a model-specific payload:

```yaml
providers:
  - id: sagemaker:jumpstart:your-endpoint
    config:
      region: us-west-2
      transform: |
        return { inputs: prompt, parameters: { max_new_tokens: 256 } };
```

The current inline-string and `file://` transform paths can log an error and fall back to the original prompt when transformation fails or returns an unusable value. Do not rely on a transform as a privacy or authorization boundary. Test the exact serialized payload with synthetic data before connecting a real endpoint. A configured `delay` waits within each invocation; it does not enforce a global request rate under concurrency.

## Optional Python deployment helper

Evals use Node.js and need no Python packages. To inspect `deploy-test-model.py`, use Python 3.10 or later and Boto3:

```bash
python -m pip install 'boto3>=1.43.98,<2'
python examples/provider-amazon-sagemaker/deploy-test-model.py --help
```

Deployment creates billable AWS resources. Configure a [SageMaker execution role](https://docs.aws.amazon.com/sagemaker/latest/dg/sagemaker-roles.html). The invoking identity needs the relevant `CreateModel`, `CreateEndpointConfig`, `CreateEndpoint`, and `DescribeEndpoint` actions, plus scoped [`iam:PassRole`](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_passrole.html). Role discovery may also need `iam:GetRole` or `iam:ListRoles`. Plan resource cleanup separately, or use an existing endpoint.
