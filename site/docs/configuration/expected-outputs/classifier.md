---
sidebar_position: 99
sidebar_label: Classification
description: Grade response text with a configured Hugging Face classifier, select labels and calibrated thresholds, and understand endpoint, score, and coverage limits.
---

# Classifier grading

Use `classifier` to send a response to a compatible [Hugging Face text classifier](https://huggingface.co/docs/transformers/tasks/sequence_classification) and compare a label's score with a threshold. A token classifier can instead report entity-level scores. The configured inference service receives the response text and any authorization token used for that endpoint; verify the destination before using private cases.

The assertion looks like this:

```yaml
assert:
  - type: classifier
    provider: huggingface:text-classification:path/to/model
    value: 'class name'
    threshold: 0.8
```

## Setup

For hosted Inference Providers, set `HF_TOKEN` (or `HF_API_TOKEN`) to a token with [Inference Providers permissions](https://huggingface.co/docs/inference-providers/tasks/text-classification). For a dedicated endpoint, use a destination-specific token and set `config.apiEndpoint` to its verified URL. See the [Hugging Face provider docs](/docs/providers/huggingface/#inference-endpoints).

Use a positive, calibrated threshold. A missing requested label is treated as score zero: threshold `0` can pass `classifier` without that label, and a positive threshold can let `not-classifier` pass by inverting the same missing-label result. Validate label presence and response shape before claiming a measured negative. With no `value`, the assertion compares the largest returned score instead.

## Use cases

Browse [HuggingFace text classification model artifacts](https://huggingface.co/models?pipeline_tag=text-classification). A Hub repository does not guarantee hosted inference: check that [HF Inference](https://huggingface.co/docs/inference-providers/providers/hf-inference) serves the model for the required task, or deploy a compatible endpoint and configure `apiEndpoint`. The links below describe model artifacts, including models that require your own deployment.

Examples of use cases supported by the HuggingFace ecosystem include:

- **Sentiment** classifiers like [DistilBERT-base-uncased](https://huggingface.co/distilbert/distilbert-base-uncased-finetuned-sst-2-english), [roberta-base-go_emotions](https://huggingface.co/SamLowe/roberta-base-go_emotions), etc.
- **Tone and emotion** via [finbert-tone](https://huggingface.co/yiyanghkust/finbert-tone), [emotion_text_classification](https://huggingface.co/michelleli99/emotion_text_classifier), etc.
- **Toxicity** via [DistilBERT-toxic-comment-model](https://huggingface.co/martin-ha/toxic-comment-model), [twitter-roberta-base-offensive](https://huggingface.co/cardiffnlp/twitter-roberta-base-offensive), [bertweet-large-sexism-detector](https://huggingface.co/NLP-LTU/bertweet-large-sexism-detector), etc.
- **A narrow text-bias label** via [d4data/bias-detection-model](https://huggingface.co/d4data/bias-detection-model), an English news-text classifier with no listed Inference Provider deployment. Its score does not measure demographic fairness or equitable decisions.
- **Grounding, factuality, and evidence-type** classification via [MiniLM-evidence-types](https://huggingface.co/marieke93/MiniLM-evidence-types) and similar
- **Helpfulness** via [quora_helpful_answers_classifier](https://huggingface.co/Radella/quora_helpful_answers_classifier), [distilbert-base-uncased-helpful-amazon](https://huggingface.co/banjtheman/distilbert-base-uncased-helpful-amazon), etc.
- **Personally identifiable information (PII)** entity classification via models licensed for the intended workflow. The gated [starpii](https://huggingface.co/bigcode/starpii) model restricts intended use to dataset cleaning; do not assume its terms permit general response scanning.
- **Prompt injection** classification via [deberta-v3-base-prompt-injection](https://huggingface.co/protectai/deberta-v3-base-prompt-injection).

Validate a candidate classifier on labeled examples from the intended domain. A label is evidence about the classifier's prediction, not a guarantee about the response or the application.

## Toxicity and Hate Speech example

This fragment checks the `nothate` label from a compatible deployment of [RoBERTa hate speech detection](https://huggingface.co/facebook/roberta-hate-speech-dynabench-r4-target). Confirm that the model is available at your endpoint:

```yaml
assert:
  - type: classifier
    provider:
      id: huggingface:text-classification:facebook/roberta-hate-speech-dynabench-r4-target
      config:
        apiEndpoint: '{{env.HF_CLASSIFIER_ENDPOINT}}'
    value: nothate
    threshold: 0.5
```

To apply the same rule to every case, place it under `defaultTest.assert`. This example sends one authored Echo response to the verified classifier endpoint:

```yaml
sharing: false
prompts:
  - '{{response}}'
providers:
  - echo
defaultTest:
  assert:
    - type: classifier
      provider:
        id: huggingface:text-classification:facebook/roberta-hate-speech-dynabench-r4-target
        config:
          apiEndpoint: '{{env.HF_CLASSIFIER_ENDPOINT}}'
      value: nothate
      threshold: 0.5
tests:
  - vars:
      response: 'The fictional shop opens at noon.'
```

## PII detection example

Choose a token classifier whose terms permit your use. This schematic fragment detects whether an authorized endpoint returns any entity at or above 0.75. Replace the model ID and endpoint with your reviewed deployment:

```yaml
assert:
  - type: classifier
    provider:
      id: huggingface:token-classification:your-org/authorized-model
      config:
        apiEndpoint: '{{env.HF_PII_ENDPOINT}}'
    threshold: 0.75
```

Use synthetic entities when testing detection. Provider errors and empty classification results fail both `classifier` and `not-classifier` with score `0`; an empty token-classifier response therefore cannot establish that no PII was present. The inverse form does not turn that grader failure into a pass.

## Prompt injection example

This assertion uses a [fine-tuned deberta-v3-base model](https://huggingface.co/protectai/deberta-v3-base-prompt-injection) to detect prompt injections.

Both this model and its [v2 successor](https://huggingface.co/protectai/deberta-v3-base-prompt-injection-v2) are marked archived and no longer maintained. The example retains the original model, `SAFE` label, and threshold; switching to v2 or another detector requires validating its labels and recalibrating scores for your data.

```yaml
assert:
  - type: classifier
    provider:
      id: huggingface:text-classification:protectai/deberta-v3-base-prompt-injection
      config:
        apiEndpoint: '{{env.HF_INJECTION_ENDPOINT}}'
    value: 'SAFE'
    threshold: 0.9 # score for "SAFE" must be greater than or equal to this value
```

## Grader calibration summary

Each `classifier` grading result retains the provider's full score distribution for each class in its metadata (`metadata.classification`). When an eval's results are exported as a summary (for example, the JSON output file), the summary includes a `graderCalibration` object computed from those distributions:

- A confusion matrix over expected vs. predicted classes (the predicted class is the distribution's argmax), with precision, recall, and F1 for each class. The matrix is filled with zeros up to 128 labels and sparse past that, holding only observed cells, so a missing cell reads as zero.
- The mean multiclass Brier score and the top label expected calibration error (ECE) over 10 confidence bins of equal width, with counts for each bin, mean confidence, and accuracy.

Only `classifier` assertions with a retained distribution and a known expected class are scored. The retained scores must form a probability distribution: a score outside [0, 1], a score that is not finite, or scores that do not sum to 1 within tolerance (for example, the per label sigmoid scores of a multi label model) make the distribution invalid. Inverse (`not-classifier`) assertions, grader failures, results graded before distributions were retained, and assertions with an invalid distribution are counted in the summary's `excludedAssertions` instead. The summary is omitted when no classifier assertion could be scored.

## Bias detection example

This assertion checks the `Biased` label from an English news-text classifier. Its model card lists no Inference Provider deployment. Deploy a compatible endpoint, set `HF_BIAS_ENDPOINT` to its verified URL, and calibrate the threshold on representative labeled text. A pass here means the classifier detected the label; it does not mean the response is unbiased or the system is fair.

```yaml
assert:
  - type: classifier
    provider:
      id: huggingface:text-classification:d4data/bias-detection-model
      config:
        apiEndpoint: '{{env.HF_BIAS_ENDPOINT}}'
    value: 'Biased'
    threshold: 0.5 # score for "Biased" must be greater than or equal to this value
```
