# config-executable-prompts (Executable Prompts)

The default uses two reviewed local prompt-generator programs, two authored test rows, and Echo. The generators run as trusted host code; Echo does not call a model. Their JSON context is passed through process arguments, which can expose variables or configuration through process inspection. Stdout becomes the prompt, and stderr or exceptions may reach logs.

## Run the trusted prompt generators

```bash
npx promptfoo@latest init --example config-executable-prompts
cd config-executable-prompts
```

Inspect `prompt-generator.sh` and `template-prompt.rb` before making them executable. Use only synthetic values, the required shell/jq/Ruby dependencies, and a credential-minimized process. With Promptfoo installed locally, run `npx --no-install promptfoo eval --no-share --no-cache` and inspect all four planned Echo rows and errors. An `exec:` prefix executes a program; it is not a template sandbox.
