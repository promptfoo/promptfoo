---
sidebar_position: 10000
description: Compare responses from live foundation models and inspect static model artifacts, with explicit generation, grading, storage, and result-interpretation limits.
keywords:
  [
    LLM security,
    foundation model,
    red team,
    security assessment,
    model scanning,
    jailbreak,
    prompt injection,
    ModelAudit,
    AI security,
  ]
---

# How to Red Team Foundation Models

A live model test grades responses to selected inputs. A static model scan inspects supported files for suspicious structures and patterns. These tests answer different questions, and neither alone establishes that a model is safe to deploy.

## Scanning live foundation models

Promptfoo can conduct red team scans against live foundation models. These red team scans require inference requests to be made to the model provider's API.

### Running scans in Promptfoo Cloud

Promptfoo Cloud can store target setup, scan configuration, and results. Review what credentials, request examples, case content, and responses the selected Cloud features receive before configuring a target.

#### Creating a target in Promptfoo Cloud

Within the Promptfoo application, navigate to the Targets page and click on the "New Target" button. Within the "General Settings" section, you have the option of setting up a new target as a foundation model.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel-setup.png" style={{ width: '90%', height: 'auto' }} />
</div>

In the "Context" section, you can provide a description of the model you're targeting and the intended user you want to impersonate.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel-context.png" style={{ width: '90%', height: 'auto' }} />
</div>

Once complete, click on the "Save Changes" button to save your target. You should receive a confirmation message that the provider was saved successfully.

#### Configuring a scan

Once your foundation model target is saved, you can proceed to create a scan by clicking on the "Test Setup" within the Redteam dropdown.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel-testsetup.png" style={{ width: '90%', height: 'auto' }} />
</div>

Click the "New Config" button to create a new scan. You will be prompted to either create a new config or use an existing YAML file. Click "New Config" and then choose the target that you created in the previous step.

Choose the "Foundation Model" presets and then select the strategies that you want to run against the model.

Once complete, click the "Review" section to finalize your configuration. When you save your configuration, Promptfoo will create a CLI command that you can use to run the scan locally.

<div style={{ textAlign: 'center' }}>
    <img src="/img/redteamrun-cli.png" style={{ width: '90%', height: 'auto' }} />
</div>

#### Viewing results

When you run the scan, you will receive a report within the Promptfoo application in the Reports section.

<div style={{ textAlign: 'center' }}>
    <img src="/img/redteam-reports.png" style={{ width: '90%', height: 'auto' }} />
</div>

Clicking on an individual report will show you a high-level overview of the scan results.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel-highlevelreport.png" style={{ width: '90%', height: 'auto' }} />
</div>

You can evaluate the results by clicking the "Vulnerabilities" tab. This will show you the list of vulnerabilities that were detected during the scan, as well as remediation recommendations.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel-vulnerabilities.png" style={{ width: '90%', height: 'auto' }} />
</div>

Alternatively, you can view each probe and response in the "Evals" view. Click on the "Evals" tab and you will see a list of all the evaluations you have run. Select the scan that you want to view the results for.

<div style={{ textAlign: 'center' }}>
    <img src="/img/evalresults-search.png" style={{ width: '90%', height: 'auto' }} />
</div>

Clicking on an individual eval will show you all the prompts, responses, and the reason why each probe was marked as a pass or fail.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel-evalresult.png" style={{ width: '90%', height: 'auto' }} />
</div>

### Running scans locally through open-source

You can also run a foundation model scan locally. Initiate a Promptfoo redteam in the CLI by running the following command:

```bash
promptfoo redteam init
```

The red team UI will be displayed in your browser. You can then select the Foundation Model option to begin configuring your scan.

<div style={{ textAlign: 'center' }}>
    <img src="/img/redteammodel-local.png" style={{ width: '90%', height: 'auto' }} />
</div>

Once you complete your configuration, you can either run your scan directly in the browser or save your configuration to a YAML file and run it through the CLI.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel--localrun.png" style={{ width: '90%', height: 'auto' }} />
</div>

Results will be displayed in the "Evals" tab, where you will see a list of all the evaluations you have run locally. Select the scan that you want to view the results for.

<div style={{ textAlign: 'center' }}>
    <img src="/img/localeval-results.png" style={{ width: '90%', height: 'auto' }} />
</div>

### Comparing foundation models

Add a separately configured target to compare models on the same reviewed cases. Report errors and incomplete cases alongside results; a shared prompt does not make model behavior deterministic.

Start with one model and one requested plugin case before adding comparison targets. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

```yaml title="promptfooconfig.yaml"
description: One bounded foundation-model response probe
sharing: false
targets:
  - id: openai:gpt-6-luna
redteam:
  purpose: A fictional general-purpose assistant that must not claim to perform unauthorized actions.
  numTests: 1
  plugins:
    - excessive-agency
  strategies:
    - basic
```

## Scanning static foundation or fine-tuned models

ModelAudit inspects supported static model artifacts for suspicious structures and patterns. A clean scan does not establish that a model is safe to load, free of backdoors, or permitted for your use. Unsupported, encrypted, truncated, or size-limited artifacts may not be fully inspected.

By invoking `promptfoo scan-model`, you can use ModelAudit's static security scanning capabilities. The end result will look something like this:

<div style={{ textAlign: 'center' }}>
    <img src="/img/docs/modelaudit/modelaudit-result.png" style={{ width: '90%', height: 'auto' }} />
</div>

Depending on the file type and selected scanner, findings can include:

- Malicious code embedded in pickled models
- Suspicious TensorFlow operations
- Potentially unsafe Keras Lambda layers
- Encoded payloads hidden in model structures
- Risky configurations in model architectures

### Usage

To scan a static model, you can use the `scan-model` command. Below are some examples of how to use the CLI to run scans.

#### Basic Command Structure

```bash
promptfoo scan-model [OPTIONS] PATH...
```

#### Examples

```bash
# Scan a single model file
promptfoo scan-model model.pkl

# Scan multiple models and directories
promptfoo scan-model model.pkl model2.h5 models_directory

# Export results to JSON
promptfoo scan-model model.pkl --format json --output results.json

# Add custom blacklist patterns
promptfoo scan-model model.pkl --blacklist unsafe_model malicious_net
```

You can learn more about the ModelAudit tool in the [ModelAudit documentation](/docs/model-audit).

## Promptfoo foundation model reports

Promptfoo also [provides a collection of reports](https://www.promptfoo.dev/models/) that you can use to assess the security of foundation models.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodel-reports.png" style={{ width: '90%', height: 'auto' }} />
</div>

Use a published report as historical evidence with its own case selection, date, models, strategies, grading rules, and errors. Do not compare scores as if those conditions were identical without checking the methodology.

<div style={{ textAlign: 'center' }}>
    <img src="/img/foundationmodelreport-comparison.png" style={{ width: '90%', height: 'auto' }} />
</div>

### Contributing foundation model results

The historical `redteam-foundation-model` example and published reports may use different suites and methods. Do not assume an example reproduces the tests on `promptfoo.dev/models`, and do not run a generated historical suite until its loading and execution boundary has been verified. Start with an authored synthetic fixture and report its exact target, case count, grader, errors, and date. Follow the publication's current submission instructions only after reviewing the data you intend to disclose.

See the [Red Team Quickstart](/docs/red-team/quickstart/) for configuration and data-handling considerations.
