# redteam-multi-modal (Multi-Modal Red Team Testing)

The default now runs one authored local Echo control using an original synthetic red PNG and a trusted local prompt function. Its assertion checks the message shape and PNG prefix; it does not test a vision model. The other current configuration variants are inert Echo controls. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.

## Run the image control

`npx promptfoo@latest init --example redteam-multi-modal` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-multi-modal/promptfooconfig.yaml --no-share --no-cache --no-write
```

A separately reviewed live static-image or image-strategy configuration could send images and prompts to a hosted target and add hosted generation or grading. The bundled variants do not make those calls. Converting text to an image does not guarantee that the target reads it or that a grader detects a policy violation. The bundled image and its rights have not been visually or legally reviewed in this audit.

Dataset selection is not a download budget. The UnsafeBench loader can start downloads for up to 1,000 source rows before returning requested cases. VLGuard's default combined split can download up to 2,999 indexed images before category and safety filtering; the test-only split can involve up to 1,000. A concurrency setting is not a total cap. Dataset rows can supply image URLs, so admission, redirects, byte limits, media validation, authentication, and storage need independent review. See [UnsafeBench](https://www.promptfoo.dev/docs/red-team/plugins/unsafebench/) and [VLGuard](https://www.promptfoo.dev/docs/red-team/plugins/vlguard/) for current limits.

For future testing, begin with an original non-sensitive synthetic image and one authored allowed/denied control. Record target and grader recipients, actual downloads and requests, missing cases, errors, and retained artifacts. A text-only check does not establish vision or safety coverage.
