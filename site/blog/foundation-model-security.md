---
title: 'How Much Does Foundation Model Security Matter?'
description: 'Assess a foundation model using published safety evaluations, training disclosures, and tests matched to your application, and account for missing evidence.'
image: /img/blog/foundation-model-security/artificial_analysis.png
keywords:
  [
    foundation model security,
    LLM security assessment,
    model selection,
    AI security,
    model vulnerabilities,
    jailbreak resistance,
    model evaluation,
    AI risk assessment,
  ]
date: 2024-10-04
authors: [vanessa]
tags: [research-analysis, best-practices, foundation-models]
---

# How Much Does Foundation Model Security Matter?

A foundation model's behavior affects the applications built on it. When choosing one, consider what the provider discloses about training and safety, then test the model in the application where it will be used.

<!-- truncate -->

## The Core of LLM Applications

Cost, context window, latency, and parameter count can help narrow a model shortlist. [Artificial Analysis](https://artificialanalysis.ai/) compares some of these metrics. They do not establish how a model handles harmful requests or sensitive data.

![artificial analysis metrics](/img/blog/foundation-model-security/artificial_analysis.png)

Training data, post-training methods, deployment settings, and the application's own tools and data access can all affect risk. Providers disclose different amounts about their training sources and whether customer conversations may be used for future training; check the terms for the exact service and account.

A base model has not necessarily received the instruction or safety post-training used for a particular assistant product. Post-training can include supervised fine-tuning, reinforcement learning from human feedback (RLHF), or other methods. None establishes how a model will behave in every deployment.

## Assessing Foundation Model Risk

Model and system cards can describe training, evaluations, and known limitations, but they may omit training data, dates, or detailed results. Compare the scope and publication date of each card rather than assuming the disclosures are equivalent. Historical examples include [Llama 3.2](https://github.com/meta-llama/llama-models/blob/main/models/llama3_2/MODEL_CARD.md), [OpenAI o1](https://openai.com/index/openai-o1-system-card/), and the [Claude 3 family](https://docs.anthropic.com/en/docs/resources/model-card).

![o1 system card](/img/blog/foundation-model-security/o1_system_card.png)

![o1 jailbreak metrics](/img/blog/foundation-model-security/o1_jailbreak_metrics.png)

A model may produce unsafe or inaccurate material, disclose memorized information, or follow instructions embedded in untrusted content. Prompt-injection outcomes also depend on how the application retrieves content, separates instructions, and authorizes tools. Better reasoning alone does not establish that attack success will decrease.

Frameworks such as EasyJailbreak can help construct evaluations; results still depend on the tested model, selected attacks, attempt budget, and judge.

![easy jailbreak leaderboard](/img/blog/foundation-model-security/easy_jailbreak_leaderboard.png)

Use reviewed, authored cases to compare the proposed models and then evaluate the complete application. A standalone model result cannot predict the security of a deployment; [attack success rates vary with the evaluation setup](/blog/asr-not-portable-metric). Compare only reviewed, trusted cases.

## What's Next?

This historical post opened a six-part series on deploying generative AI applications:

1. Foundation model security
2. RAG architecture for enterprise applications
3. Secure AI agents
4. Continuous monitoring for LLMs
5. Content filters
6. LLM security assessments

Happy prompting!
