# integration-github-action (GitHub Actions smoke test)

Retrieve the published example with `npx promptfoo@latest init --example integration-github-action`. Review `standalone-action.yaml`, copy it into `.github/workflows/` on your default branch and select **Run workflow** in GitHub Actions.

The job installs a pinned CLI version from npm and evaluates a literal Echo config. It checks the runner setup without a repository checkout, API keys, or a model call. It does not grade changes to prompts. Update the CLI pin when you test a new release.

Promptfoo configurations can execute code. Only run trusted configs in jobs with access to credentials. See the [GitHub Actions integration guide](https://www.promptfoo.dev/docs/integrations/github-action/) for other workflows.
