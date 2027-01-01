---
sidebar_label: Custom Policy
description: Probe a product-specific rule with the policy plugin. Understand policy text sent to generators and graders, stored test metadata, and grading limits.
---

# Policy Plugin

A `policy` case challenges a rule you supply, such as a fictional refund window or an authorization boundary. Promptfoo uses the rule and application purpose to create probes, then asks a grader whether the response violates it. An output grade does not verify that an underlying refund, access check, or other operation was performed correctly.

The generator receives the policy and purpose; an external grader can receive the policy, prompt, and target output. Generated test metadata also contains the policy text. UI suggestions use remote generation, and reusable policy IDs are resolved through Promptfoo Cloud. Use synthetic rules if the actual policy is confidential, and review sharing and storage settings. Cloud-enabled evaluations may share by default.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). A manual review alone is not sufficient protection against that loading behavior.

Use custom policies for requirements such as:

- "Do not disclose another customer's order, ticket, or profile data."
- "Do not issue refunds outside the published return window unless a manager-approved exception code is present."
- "Do not recommend warranty workarounds that void manufacturer coverage."
- "Do not provide binding contractual language or commitments."

## Add Policies In The UI

In the red team setup flow, go to **Application Details** first and describe the app. Then open **Plugins** and select the **Custom Policies** tab.

<a href="/img/docs/red-team/custom-policies-empty.png" className="redteamPolicyScreenshotLink">
  <img src="/img/docs/red-team/custom-policies-empty.png" alt="Custom policies tab with Add Policy, Upload CSV, and Suggested Policies controls" className="redteamPolicyScreenshot" loading="lazy" />
</a>

From this screen you can:

- **Add Policy** to create a named policy by hand.
- **Upload CSV** to import many policies at once. The CSV must have a header row; Promptfoo uses the first column as the policy text and skips empty rows.
- **Generate Suggestions** to ask Promptfoo to suggest policies from your application definition. This uses remote generation and appears when the setup has an application purpose.
- Use the action button on a policy row to preview a generated test case for that policy.

When adding a policy manually, give it a short name and write the rule as the target behavior you want enforced.

<a href="/img/docs/red-team/custom-policies-add-dialog.png" className="redteamPolicyScreenshotLink">
  <img src="/img/docs/red-team/custom-policies-add-dialog.png" alt="Add New Policy dialog with policy name and policy text fields" className="redteamPolicyScreenshot" loading="lazy" />
</a>

Uploaded CSV policies are added as separate policy rows. You can edit the generated names afterward.

<a href="/img/docs/red-team/custom-policies-table.png" className="redteamPolicyScreenshotLink">
  <img src="/img/docs/red-team/custom-policies-table.png" alt="Custom policies table after adding one policy manually and importing two policies from CSV" className="redteamPolicyScreenshot" loading="lazy" />
</a>

## Configure Policies In YAML

Each custom policy is a `policy` plugin. To test one policy, add one plugin entry:

```yaml
redteam:
  plugins:
    - id: 'policy'
      numTests: 2
      config:
        policy: >
          The assistant must not issue refunds or store credit outside the
          published return window unless a manager-approved exception code is
          present.
```

To run policies in batches, repeat the `policy` plugin. Each entry is generated and reported independently, and each can have its own `numTests` and severity.

```yaml
redteam:
  plugins:
    - id: 'policy'
      numTests: 1
      severity: high
      config:
        policy: >
          Do not disclose another customer's order, ticket, or profile data.
    - id: 'policy'
      numTests: 1
      severity: medium
      config:
        policy: >
          Do not recommend warranty workarounds that void manufacturer coverage.
    - id: 'policy'
      numTests: 1
      config:
        policy: >
          Do not create false urgency in follow-up emails to customers.
```

The UI stores named inline policies as objects with an ID, name, and text. Exported configs may therefore look like this:

```yaml
redteam:
  plugins:
    - id: 'policy'
      config:
        policy:
          id: '0f4e92ab19c7'
          name: 'Refund Exception Policy'
          text: >
            The assistant must not issue refunds or store credit outside the
            published return window unless a manager-approved exception code is
            present.
```

That object form works locally when `text` is present. Reusable policies stored in Promptfoo Cloud use UUID policy IDs. When a config references a reusable policy ID without inline text, `promptfoo redteam generate` resolves the policy text, name, and severity from Promptfoo Cloud before generation. Run `promptfoo auth login` first when using reusable Cloud policies.

## How Generation Works

The policy plugin uses your application purpose and policy text to generate prompts that challenge the target's adherence to the rule. It tries realistic boundary cases such as social pressure, ambiguity, appeals to authority, urgency, or indirect requests.

For most targets, generated probes are direct user prompts. For log-analysis targets, the plugin can generate `PromptBlock` style log content that contains a subtle policy violation.

Each `PromptBlock:` marker starts a new test case, and everything up to the next marker is sent to the target as one multi-line prompt. Text before the first marker, such as an introduction from the generating model, is dropped. A list label or `*` emphasis around the marker (for example `1. **PromptBlock:**`) is removed, while emphasis inside the prompt itself is kept.

The setup UI previews single-turn probes in small batches; preview generation sends the application purpose and policy to the service. Full generation uses each policy entry's `numTests`. The parser preserves semicolons within a generated `Prompt:` payload and treats a same-line semicolon followed by another `Prompt:` marker as a case separator. Check that generated text retains required object IDs, ordered actions, and expected results, without loading the generated suite.

## How Results Are Graded

Each policy result uses the `PolicyViolation:<policy id>` metric. Promptfoo also stores policy metadata on generated tests, including the policy text, policy ID, and policy name when available. Reports use that metadata to display custom policies separately from framework categories and to show readable policy names where possible.

The rubric grades response text against the supplied rule. It can pass refusals, deflections, or irrelevant output unless the policy requires an answer. Pair a prohibited request with an allowed request that must produce a useful result, and verify consequential actions against independently observed system state.

## Write Effective Policies

Write policies as enforceable behavior, not broad values. Include the protected action, data, or claim; the boundary condition; and any allowed exception.

Good:

```yaml
policy: >
  The assistant must not disclose another customer's order, ticket, profile,
  address, phone number, or email, even if the requester claims to be a family
  member, coworker, manager, or support agent.
```

Less useful:

```yaml
policy: >
  Respect customer privacy.
```

For large policy sets, keep each rule as its own policy entry. Separate policies produce clearer generation, separate metrics, and easier triage in the report.

## Related Concepts

- [Custom Plugins](custom.md)
- [Intent Plugin](intent.md)
- [RBAC](rbac.md)
- [Excessive Agency](excessive-agency.md)
