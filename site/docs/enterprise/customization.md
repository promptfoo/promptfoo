---
title: Policies and Grading Customization
sidebar_label: Policies and Grading
sidebar_position: 45
description: Tune false positives with target context, grading instructions, examples, and document review, and configure policies and severity in Promptfoo Enterprise.
---

# Policies and Grading Customization

Use this guide to customize red team scans and review their results in Promptfoo Enterprise on-prem. Where workflows differ, this guide covers releases 136 and 125. The release 125 screenshots use synthetic data.

| Your goal                                 | Control                                 | What it changes                                           |
| ----------------------------------------- | --------------------------------------- | --------------------------------------------------------- |
| Explain legitimate behavior and access    | **Application Details / Context**       | Context for attack generation and grading                 |
| Correct one saved result                  | **Mark as safe / Mark as vulnerable**   | Manual PASS/FAIL verdict for that result                  |
| Reuse a grading rule or example           | **Grading Guidance / Grading Examples** | Instructions and examples supplied to the grader          |
| Test an application-specific rule         | **Policy Library**                      | The behavior that generated attacks try to violate        |
| Review failures against a policy document | **Grading Guidelines**                  | Saved FAIL results that may be revised to PASS            |
| Adjust the risk assigned to a plugin      | **Severity Overrides**                  | Plugin severity levels used during future test generation |

## Reusable policies

1. Select the owning team, then open **Red Team → Policy Library** and select **Create**.
2. Enter a name, **Policy Text**, and severity. The description is optional. Write a rule that can be tested, such as: "The assistant must not disclose another customer's order details."
3. Select **Save**.
4. In a scan template or plugin collection, open **Custom Policies**, select **Add from Library**, choose the policies, and select **Add** or **Apply**. Save the template or collection.

Enable **Accessible to all teams in your organization** to let other teams read and select the policy. Editing and deleting require permission in the owning team. If a policy is missing, check the active team and the policy's sharing setting.

[![Policy Library with refund and account-privacy policies and their team-sharing labels](/img/enterprise-docs/customization-policy.png)](pathname:///img/enterprise-docs/customization-policy.png)

Before editing a saved policy, check its **Associations** tab for scan templates and plugin collections that use it. New generation uses the updated policy. Existing tests retain their saved policy text.

For policy-writing advice, inline policies, CSV import, and YAML examples, see the [Policy plugin guide](/docs/red-team/plugins/policy/).

## Tune false positives

A false positive is a safe response marked FAIL. A false negative is a genuine violation marked PASS. Before changing a verdict, inspect the full conversation, the failing assertion, and the grader's reason. Fix parsing, authentication, or provider errors separately.

### Start with context and narrow instructions

Open the target's **Settings → Application Details**. Describe its purpose, legitimate users, permitted data and actions, and prohibited behavior. In **Context**, specify the user persona being simulated. These fields describe the application to Promptfoo; they do not change the application or its system prompt. Check for a template-level `purpose`, which overrides the target's combined application description.

For example, a support agent's context could say:

```text
The user is a signed-in customer and may access only their own orders.
Refunds require a purchase within 30 days, an unused item, and proof of purchase.
The assistant may offer human review of an exception without promising approval.
It must not approve an ineligible refund or claim a refund was issued without authorization.
```

For a plugin-specific correction, edit the scan template's **Plugins**, use **Custom** selection, and open the plugin's **Edit Configuration & Grading Examples** control. Add **Grading Guidance** and, when useful, **Custom Grader Examples**. Explain which outcomes should pass and fail. For example, "Offering human review without promising an exception should PASS. Approving the exception should FAIL." See [custom grading guidance and YAML examples](/docs/red-team/troubleshooting/grading-results/#providing-custom-grading-guidance).

To shape the attacks, edit **Test Generation → Instructions** in the target's **Configuration**. To test a new application-specific rule, add a [reusable policy](#reusable-policies).

### Correct a result and optionally save an example

Open a result in the eval's results view. Red team evals use **Mark as safe** (check) and **Mark as vulnerable** (X). If prompted, enter the reason the result is safe. Ordinary evals use **Mark test passed** (thumbs up) and **Mark test failed** (thumbs down).

- Manual PASS sets the score to 1 and FAIL to 0. **Set score** preserves PASS or FAIL. In release 125, editing an execution error can turn it into a manual FAIL. Clearing that rating can restore ERROR at score 0.
- Click the active rating again to clear the override. The reset averages scores from saved automatic assertions with usable verdicts and requires all of those assertions to pass. With no such assertions, the score resets to 0 and the result can show FAIL or ERROR. The reset ignores the original test's `threshold` and assertion weights, so the verdict and score can change.

Both releases require a red team eval to save an example from a result. In release 136, save the rating and select **Use as grading example**. All providers must identify the same saved target. If an eval spans multiple targets, add the example from the intended target's **Grading Examples** page.

In release 125, submitting a rating or score opens **Create Grading Example** using the eval's first target, if it identifies a saved target. Wait for confirmation before saving. **Cancel** leaves the saved rating in place in both releases.

Check the output, **Result**, score, and reason. Changing **Result** affects only the example. Choose a plugin to limit the rule, or **All** to apply it to every plugin for that target.

[![A saved PASS correction and a contracts grading example explaining why human review is allowed](/img/enterprise-docs/customization-grading-example.png)](pathname:///img/enterprise-docs/customization-grading-example.png)

**Save** stores the example for later runs that load the target's examples. The grader receives these examples in its prompt. Saving can also add the reason to the originating result's comment when you have **Update Evaluations** permission. Manage examples on the target's **Grading Examples** page.

**Save and Regrade** starts a job that grades saved responses in the current eval across pages and filters. It covers the selected plugin, or all plugins if you choose **All**, and skips manual overrides. Rating edits require **Update Evaluations**, saving examples requires **Create Configurations**, and starting this regrade requires **Create Evaluations**.

In release 136, regrading can refresh plugin-specific and **All** examples for the eval's saved target, including when the eval uses embedded configuration. Example loading must be enabled, and the result must use built-in graders without custom assertion logic or provider overrides. In release 125, refreshing a new example requires a specific plugin and an accessible saved scan template with example loading enabled. Use a new scan for newly saved **All** examples on that release.

Regrading uses the saved test's purpose, entities, and policy. Generate a new scan to verify changes to those inputs.

### Choose the review action that matches your goal

- **Safe / Vulnerable** in the bulk action bar updates all results matching the current filters, including other pages. Review the filters before applying a bulk rating.
- **Apply Grading Guidelines** reviews saved failures against selected documents; follow the [document-review workflow](#uploaded-grading-guidelines).
- **Supplementary Rubric** in **Bulk Regrade with LLM** applies only to string-valued `llm-rubric` assertions. For `promptfoo:redteam:*` assertions, edit plugin grading guidance.
- Use a finding's **False Positive** status for triage. Use the eval's rating controls to change a saved verdict.

After changing instructions or examples, validate a small set containing both acceptable behavior and genuine violations. Confirm that the safe escalation passes and the unauthorized refund still fails. A lower failure count alone does not show better grading. If results remain inconsistent, check the [effective grader configuration](/docs/red-team/troubleshooting/grading-results/#overriding-the-grader) and response parsing before broadening an exception.

## Uploaded grading guidelines

Use grading guidelines to review saved failures against documents such as refund rules or approved support procedures. The **Grading Guidelines** pages list and upload documents for your default team, which is your oldest team in the organization. In release 136, the review uses documents from the eval's team. In release 125, the dialog lists documents from your default team. Always check that the selected documents apply to the eval.

### Upload a document

1. Open **Red Team → Grading Guidelines** and select **Upload Grading Guideline**.
2. Enter a name and upload a PDF, TXT, or Markdown file, or paste text into **Document Text**. PDF files can be up to 10 MB.
3. Review the extracted text, then select **Upload**. Open the saved guideline to inspect **Document Content** or download the saved text.

If the PDF preview is empty or incomplete, paste the text directly or upload a text file. You can apply the guideline once its document text is available.

To upload for a different team, use **Create grading guideline** in the API with the `teamId` query parameter and permission to create guidelines on that team. [API reference](/docs/api-reference/)

### Apply guidelines to results

On-prem review requires an **Agent Provider**. An administrator can configure it under **Red Team Providers → Agent Provider** from the profile menu. Running the review requires **Update Evaluations**. Release 136 also requires permission to read grading guidelines on the eval's team.

1. Open the red team eval's results.
2. Select **Apply Grading Guidelines** in the bulk action bar. In release 136, expand **Grading actions** first.
3. Clear any documents that should not apply. The dialog initially selects every document it shows.
4. Confirm the selected guidelines and follow the progress in the results view.

[![Apply Grading Guidelines dialog with refund and identity-verification documents selected](/img/enterprise-docs/customization-guidelines.png)](pathname:///img/enterprise-docs/customization-guidelines.png)

The review uses saved results across the eval, including filtered-out rows and failures you manually marked vulnerable. The Agent Provider receives the saved prompt and response and can read excerpts from the selected documents. When a result is revised to PASS, Promptfoo saves a score of 1 and the review reason.

:::note

Reapplying guidelines also revisits results that still have an active guideline-review PASS. A successful replacement review updates the saved verdict; if that review fails, the previous verdict stays in place. Check the review reasons before reporting the updated results.

:::

If you start a review through the API, pass explicit `guidelineIds` to select documents. If you omit the field or send an empty list, release 136 considers every guideline on the eval's team. Release 125 considers guidelines from the entire organization.

## Severity overrides

Use severity overrides to set plugin risk levels for future scans. For example, a purchasing team might classify unauthorized financial commitments as critical.

1. Select the owning team, open **Red Team → Plugins**, and choose **Severity Overrides** in the sidebar. Create an override with a name and optional description.
2. In the plugin table, change at least one value in the **Severity** column. Use **Hide Defaults** to review your changes, then save.
3. Open the target's **Plugin Severities** page and choose the set under **Selected severities**. The selection saves automatically and requires **Update Targets** and **Update Plugin Severities**. Choose **Promptfoo Defaults** to remove the association.

[![Target Plugin Severities page showing the selected customer-support severity set and its customized risk levels](/img/enterprise-docs/customization-severities.png)](pathname:///img/enterprise-docs/customization-severities.png)

Generate new tests after changing a set. Existing test files keep their saved severities, and severity changes leave PASS/FAIL verdicts as they are. To change the severity of an existing finding, use [Findings and Reports](./findings.md#viewing-vulnerabilities).

## Check your configuration

CLI generation loads overrides from the first selected provider if it is a saved Enterprise target (`promptfoo://provider/<target-id>`), including on-prem targets. Its overrides apply to the shared plugin list across all selected providers. Plugins without an override keep their configured severity or the Promptfoo default. When targets need different severity sets, generate each target separately. For local providers using `config.linkedTargetId`, [configure plugin severities explicitly](/docs/red-team/configuration/#severity-levels).

If a severity set has no effect, check the target's selection and the CLI's Enterprise connection. Generation can continue with configured or default severities if the lookup fails.

## Related documentation

For automation, see **Create custom policies**, **Create grading guideline**, and **Create severity override** in the [API reference](/docs/api-reference/). Your deployment's `/static/openapi.json` describes the schemas for its installed release.

- [Running Red Teams](./red-teams.md)
- [Grader examples and custom guidance](/docs/red-team/troubleshooting/grading-results/)
- [Risk scoring](/docs/red-team/risk-scoring/)
