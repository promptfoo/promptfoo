# Portable Bedrock Converse configuration

Import `BedrockConverseConfigInputSchema`,
`BedrockConverseProviderOptionsInputSchema`, their inferred input types, and their
JSON Schema documents from `promptfoo/contracts`. Use `safeParse` for serializable
authoring input. Conversion to JSON Schema fails on unrepresentable types.

The options schema pairs `bedrock:converse:<model>` IDs with the Converse config.
Native model IDs, regional inference profiles and application inference profile
ARNs are supported. IDs redirected to Responses, Messages, or bidirectional audio
are excluded. This is route coverage, not a model availability or permissions check.
Bare `bedrock:<model>` IDs currently use InvokeModel and are outside this contract.
Agents, knowledge bases, embeddings, InvokeModel and native API configuration are
also outside this contract.

Coverage follows the current runtime: AWS credentials/profile/bearer key, region,
endpoint, guardrails, sampling aliases, thinking, Nova reasoning, service tiers,
MCP, the three tool formats, tool choices, and callback strings. The config does
not toggle streaming; streaming uses a separate runtime entry point.

The schema preserves templates in single tool file references and lists of references.
For example, set `tools: '{{ env.BEDROCK_TOOLS }}'` with `BEDROCK_TOOLS=file://tools.json`.
The provider renders each reference before loading the file.

Native Converse tools require `type: object` in `toolSpec.inputSchema.json`.
OpenAI `function.parameters`, Anthropic `input_schema`, and shorthand `parameters`
follow the same rule, but may be omitted or set to `{}` for no-argument tools.
The provider supplies an empty object schema at runtime in those cases. It maps
OpenAI `function.strict` to
`toolSpec.strict` when supplied. Nested schema keywords and
`additionalModelRequestFields` remain open JSON. Runtime callback functions are
excluded. No defaults, credentials, file reads or SDK initialization occur in the
portable layer; omitted credentials retain the runtime provider chain.

Model-specific thinking/sampling restrictions remain runtime decisions. The schema
does not add fields from pending PR #11568 (such as request metadata or output
configuration) before that implementation lands. Update this contract alongside
future Converse routing and request changes.

Embedded MCP uses the client-only contract; standalone provider transforms and
`defaultArgs` are not accepted. Set `enabled: true` to enable the runtime client.

This PR builds on the OpenAI/MCP contracts on main, independently of the Gemini
contract and reasoning refactor. Global YAML/editor and Cloud MCP wiring are separate work.
