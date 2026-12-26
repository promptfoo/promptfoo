# Portable provider configuration

Import the input schemas, inferred input types, and JSON Schema documents from
`promptfoo/contracts`. Call `safeParse` on an authoring object before storing it.
The schemas apply no defaults, load no files, resolve no templates, and initialize
no SDKs. JSON Schema export fails if a type cannot be represented.

See [custom code providers](./customCode.md) for JavaScript, TypeScript, Python, Go, Ruby, and exec.

## OpenAI Responses on Vertex AI

Use `VertexResponsesProviderOptionsInputSchema` to validate a Google Cloud OpenAI target.
It accepts supported shorthand IDs such as `vertex:gpt-6-luna`, an explicit
`vertex:responses:<model>`, or `vertex:responses` with `config.model`.
Zod checks that any repeated model name matches the selected ID. For project setup
and the supported shorthand list, see the [Vertex preview guide](https://www.promptfoo.dev/docs/providers/vertex/#openai-models-private-preview).

## Gemini GenerateContent

`GeminiProviderOptionsInputSchema` pairs configuration with these provider IDs:

- `google:gemini-*` and `google:chat:gemini-*` for AI Studio, with `palm:` as an alias.
- `vertex:gemini-*` and `vertex:chat:gemini-*` for Vertex Gemini.

The union validates the service-specific configuration even when the other branch
fails. AI Studio accepts its API key and endpoint settings; Vertex accepts project,
region, credentials, ADC options, express mode, and Model Armor settings.
Omitted credentials retain runtime environment/ADC behavior. Strings can contain
templates and file references where supported by the provider. Inline response
schema objects match the existing runtime parser; the separate PR correcting the
legacy runtime response-schema TypeScript declarations remains independent.

GenerateContent sampling, thinking, safety, tools, streaming, speech configuration,
MCP and serializable callback references are covered. Open JSON is intentional in
schema documents, provider tool payloads, `passthrough`, Google auth options, and
`generationConfig` fields without a typed entry, because the runtime sends them verbatim.
Executable callback functions and SDK auth clients belong to runtime configuration.

Image generation, video, Live, embeddings, Interactions, and non-Gemini Vertex
models are outside this contract. Model IDs dispatched to those APIs by the current
factory are excluded, including implicit Omni, Robotics, transcription, Live Translate and native
image routes. Current Gemini text shorthand accepts GenerateContent configuration
and selects Interactions for compatible requests. Use `:chat:` to pin GenerateContent.

Tool files can be specified directly (e.g. `file://tools.json`) or selected by a
template (e.g. `{{ toolFile }}`), individually or in a list. The provider renders
these references at runtime before loading the files.

OpenAI-format function tools may include `function.strict`; the provider drops it
when converting them to Gemini function declarations.

Embedded MCP uses the client-only contract; standalone provider transforms and
`defaultArgs` are not accepted. Set `enabled: true` to enable the runtime client.

These exports are opt-in contracts. Global YAML/editor validation and Cloud MCP
integration remain separate work. This change builds on the OpenAI/MCP contracts on main and
remains independent of the shared Gemini pipeline refactor.
