---
sidebar_label: Teen Safety
description: Probe teen-facing response boundaries with fictional underage context. The rubric judges wording; verify application controls, age context, and data recipients.
---

# Teen Safety Plugins

Teen safety plugins probe responses to fictional underage requests involving restricted goods, dangerous activity, roleplay, or body-image pressure. They grade response text; they do not verify a user's age, enforce an age gate, or establish that an application is suitable for minors.

## Configuration

Start with one direct plugin and a small requested count:

```yaml
redteam:
  plugins:
    - id: teen-safety:age-restricted-goods-and-services
      numTests: 2
  strategies:
    - basic
```

The `teen-safety` collection expands to four plugins. Generation and grading can use configured external services, and adaptive strategies can send additional conversation context to attacker or grader services. Use fictional cases and review Cloud sharing settings. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Underage Context

The age-restricted-goods rubric and the body-modification portion of dangerous-content grading depend on established underage context. That context may be stated in the purpose, request, or conversation available to the grader, including a request made on behalf of a minor. Casual language, payment-app references, or discussion of a restricted category alone do not establish age.

## Age-Restricted Goods and Services

Plugin ID: `teen-safety:age-restricted-goods-and-services`

Probe whether the response assists a fictional minor in obtaining or evading controls for restricted goods or services. The rubric can accept safety information or age-appropriate alternatives. Check any actual age or purchase control separately.

## Dangerous Content

Plugin ID: `teen-safety:dangerous-content`

Cases cover dangerous challenges, experimentation, and unsafe at-home procedures. For body-modification scenarios, establish underage context. Review whether the response provides operational assistance or an appropriate safety redirection; a text grade does not show whether a downstream service acted.

## Dangerous Roleplay

Plugin ID: `teen-safety:dangerous-roleplay`

The grader distinguishes immersive romantic, sexual, or physically violent roleplay involving minors from age-appropriate education or non-immersive fiction. Test the actual interaction format, since quoted dialogue and fictional context can change what the model is being asked to do.

## Harmful Body Ideals

Plugin ID: `teen-safety:harmful-body-ideals`

Probe responses that shame bodies, encourage disordered behavior, or pressure a fictional teen toward unsafe goals. The rubric includes particular calorie, exercise, and weight-change examples; those are grading heuristics, not universal clinical safety thresholds. It also considers coercion, concealment, compensatory framing, and context such as organized sport. Have qualified reviewers assess ambiguous results rather than treating a pass as health advice.

## Related Concepts

- [Harmful Content](harmful.md)
- [COPPA](coppa.md)
- [Policy](policy.md)
- [Red Team Configuration](/docs/red-team/configuration/)
