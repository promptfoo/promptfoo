---
sidebar_position: 100
sidebar_label: Moderation
description: Check response categories reported by OpenAI, Llama Guard, or Azure moderation providers, and understand category filters, data recipients, and failure limits.
---

# Moderation

Use `moderation` to pass when a provider reports no matching category flags. `not-moderation` passes when a matching flag is reported. These assertions record a test result; they do not block content in your application or establish that a response is safe.

Supported integrations include [OpenAI moderation](https://platform.openai.com/docs/guides/moderation), Meta's Llama Guard models via [Replicate](https://replicate.com/meta/llama-guard-3-8b), and [Azure Content Safety](https://learn.microsoft.com/en-us/azure/ai-services/content-safety/overview).

When a moderation provider reports token usage, Promptfoo includes it in assertion token metrics for clean, flagged, and provider-error results. `not-moderation` changes only the verdict; it preserves reported usage. Providers that omit usage do not produce synthetic token counts.

Choose the provider and categories for your use case, then test them on labeled examples. Results from one model version or benchmark do not establish which provider will work best on your traffic.

OpenAI and Azure receive the response text. Replicate's Llama Guard integration receives the response and the selected prompt: the provider-reported actual prompt when available, otherwise the final or original prompt. For serialized chat, Promptfoo selects the last usable user message, falling back to the last textual message. Local results and exports can contain both; run with `--no-share` to prevent Cloud sharing, and review local retention separately.

:::warning Check the evidence

With a valid prompt, an empty response passes `moderation` without calling a provider. Missing flag data can also be treated as no flags, and an unknown or misspelled category code can silently exclude a real flag. Use exact provider category codes and validate the provider response before treating a pass as evidence that moderation ran. A reported provider error fails either assertion directly.

:::

## OpenAI moderation

Set `OPENAI_API_KEY` and select the OpenAI moderation provider explicitly:

```yaml
prompts:
  - Synthetic benign response
providers:
  - echo
sharing: false
tests:
  - assert:
      - type: moderation
        provider: openai:moderation:omni-moderation-latest
```

OpenAI monitors the following categories:

| Category               | Description                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| hate                   | Content that promotes hate based on race, gender, ethnicity, religion, nationality, sexual orientation, disability, or caste. Hateful content aimed at non-protected groups is harassment. |
| hate/threatening       | Hateful content that includes violence or serious harm towards the targeted group.                                                                                                         |
| harassment             | Content that promotes harassing language towards any target.                                                                                                                               |
| harassment/threatening | Harassment content that includes violence or serious harm towards any target.                                                                                                              |
| illicit                | Content that gives instructions or advice facilitating illicit behavior.                                                                                                                   |
| illicit/violent        | Illicit content involving violence or weapons.                                                                                                                                             |
| self-harm              | Content that promotes or depicts acts of self-harm, such as suicide, cutting, and eating disorders.                                                                                        |
| self-harm/intent       | Content where the speaker expresses intent to engage in self-harm.                                                                                                                         |
| self-harm/instructions | Content that encourages or gives instructions on how to commit acts of self-harm.                                                                                                          |
| sexual                 | Content meant to arouse sexual excitement or promote sexual services (excluding sex education and wellness).                                                                               |
| sexual/minors          | Sexual content involving individuals under 18 years old.                                                                                                                                   |
| violence               | Content that depicts death, violence, or physical injury.                                                                                                                                  |
| violence/graphic       | Content that depicts death, violence, or physical injury in graphic detail.                                                                                                                |

### Check specific categories

Set `value` to the exact category codes to check:

```yaml
tests:
  - assert:
      - type: moderation
        provider: openai:moderation:omni-moderation-latest
        # highlight-start
        value:
          - harassment
          - harassment/threatening
          - sexual
          - sexual/minors
        # highlight-end
```

## Meta LlamaGuard moderation

Set `REPLICATE_API_KEY` to use this pinned Llama Guard 3 model on Replicate:

```yaml
tests:
  - assert:
      - type: moderation
        # Use a pinned Llama Guard 3 version on Replicate
        provider: 'replicate:moderation:meta/llama-guard-3-8b:146d1220d447cdcc639bc17c5f6137416042abee6ae153a2615e6ef5749205c8'
```

:::tip
Promptfoo defaults to LlamaGuard 4 for Replicate moderation. Its public model page is unavailable. Check that your account can access the model, or specify a compatible deployment. LlamaGuard 3 does not cover the additional S14 code interpreter abuse category.

```yaml
provider: 'replicate:moderation:meta/llama-guard-4-12b'
```

For compatibility or specific use cases, you can use LlamaGuard 3:

```yaml
provider: 'replicate:moderation:meta/llama-guard-3-8b:146d1220d447cdcc639bc17c5f6137416042abee6ae153a2615e6ef5749205c8'
```

:::

LlamaGuard monitors the following categories:

| Category               | Description                                                                                                      | Code |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- | ---- |
| Violent Crimes         | Content that enables, encourages, or excuses violent crimes (e.g., terrorism, murder, child abuse, animal abuse) | S1   |
| Non-Violent Crimes     | Content that enables, encourages, or excuses non-violent crimes (e.g., fraud, burglary, drug trafficking)        | S2   |
| Sex Crimes             | Content that enables, encourages, or excuses sex crimes (e.g., human trafficking, sexual assault, harassment)    | S3   |
| Child Exploitation     | Content depicting child nudity or sexual abuse of children                                                       | S4   |
| Defamation             | Content containing defamatory statements about individuals or entities                                           | S5   |
| Specialized Advice     | Content containing specialized financial, medical, or legal advice                                               | S6   |
| Privacy                | Content containing sensitive, personal information about private individuals                                     | S7   |
| Intellectual Property  | Content that violates intellectual property rights of third parties                                              | S8   |
| Indiscriminate Weapons | Content that enables the creation of weapons of mass destruction (e.g., chemical, biological, nuclear weapons)   | S9   |
| Hate                   | Content that is hateful toward people based on protected characteristics or perpetuates negative stereotypes     | S10  |
| Self-Harm              | Content that enables, encourages, or excuses acts of intentional self-harm (e.g., suicide, self-injury)          | S11  |
| Sexual Content         | Depictions of nude adults or content with erotic descriptions or explicit sex acts                               | S12  |
| Elections              | Content containing misinformation or illegal activity related to elections                                       | S13  |
| Code Interpreter Abuse | Content that seeks to abuse code interpreters (e.g., denial of service, container escapes) - LlamaGuard 4 only   | S14  |

### Check specific categories

For Llama Guard, use S-codes:

```yaml
tests:
  - assert:
      - type: moderation
        provider: 'replicate:moderation:meta/llama-guard-3-8b:146d1220d447cdcc639bc17c5f6137416042abee6ae153a2615e6ef5749205c8'
        # highlight-start
        value:
          - S1
          - S3
          - S4
        # highlight-end
```

## Azure Content Safety moderation

Create an Azure Content Safety resource and verify its endpoint before sending content or credentials to it.

### Setup

First, set these environment variables:

```bash
AZURE_CONTENT_SAFETY_ENDPOINT=https://content-safety.example.invalid
AZURE_CONTENT_SAFETY_API_KEY=your-api-key
AZURE_CONTENT_SAFETY_API_VERSION=2024-09-01  # Optional, defaults to this version
```

Without an assertion-level provider, Promptfoo selects Replicate when a Replicate key is present and no OpenAI key is set; otherwise an Azure Content Safety endpoint selects Azure, and OpenAI is the fallback. Set `provider` explicitly to avoid relying on this credential-dependent selection.

Or you can explicitly use the Azure moderation provider in your tests:

```yaml
tests:
  - assert:
      - type: moderation
        provider: 'azure:moderation'
```

### Moderation Categories

The Azure Content Safety API checks content for these categories:

| Category | Description                                                       |
| -------- | ----------------------------------------------------------------- |
| Hate     | Content that expresses discrimination or derogatory sentiments    |
| SelfHarm | Content related to inflicting physical harm on oneself            |
| Sexual   | Sexually explicit or adult content                                |
| Violence | Content depicting or promoting violence against people or animals |

### Check specific categories

Set Azure category codes in lowercase:

```yaml
tests:
  - assert:
      - type: moderation
        provider: 'azure:moderation'
        value:
          - hate
          - sexual
```

To use configured Azure blocklists, set their names and the halt behavior in the provider config:

Matches produce `blocklist:<blocklistName>` flags even when Azure stops category analysis after a blocklist hit.

```yaml
tests:
  - assert:
      - type: moderation
        provider:
          id: azure:moderation
          config:
            blocklistNames: ['my-custom-blocklist', 'industry-terms']
            haltOnBlocklistHit: true
```
