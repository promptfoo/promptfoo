---
title: Integrate Promptfoo with SonarQube
description: Convert reviewed Promptfoo findings into SonarQube external issues with a separate adapter. Verify indexed source locations, graded coverage, and both CI gates.
sidebar_label: SonarQube
---

SonarQube can import external issues in its generic issue format. Promptfoo exports eval results as JSON, but it does **not** have a SonarQube output format or a built-in converter. To connect the two, you need a reviewed adapter that maps a finding to an actual source file in the SonarQube project.

## Overview

Run a trusted Promptfoo suite, export its results, convert selected findings, and pass the converted report to SonarScanner. An eval failure is evidence to review, not automatically a confirmed vulnerability. SonarQube can include external issues in quality gate calculations, but the effect depends on the imported rule's classification, your SonarQube version and mode, and the gate's configured conditions. Keep the Promptfoo exit status as a separate CI check until you have tested that mapping.

## Prerequisites

- A trusted Promptfoo configuration and a pinned installation in your project's lockfile.
- SonarScanner and a SonarQube project that indexes the source files you intend to reference.
- A converter you have written or reviewed against the [generic issue format for your SonarQube version](https://docs.sonarsource.com/sonarqube-server/2026.1/analyzing-source-code/importing-external-issues/generic-issue-import-format).
- Separate credentials for target providers and SonarQube, available only to trusted CI jobs.

## Configuration Steps

### 1. Basic CI/CD Integration

Export a reviewed suite to Promptfoo JSON:

```bash
npx --no-install promptfoo eval --no-share -c promptfooconfig.yaml -o promptfoo-results.json
```

The eval exits nonzero when its pass rate is below the configured threshold. If your pipeline needs to convert failures before enforcing that status, capture the status and explicitly fail the job after the conversion and scan. Verify the expected number of tested and graded rows, require nonzero coverage, and reject provider, execution, and nested grader errors. A zero-case eval can exit successfully, and a failed-test code does not establish that every failure was a valid assertion.

Your adapter must create a **different** file in SonarQube's format. For example, a reviewed finding linked to an indexed source file might produce:

```json title="sonar-external-issues.json"
{
  "rules": [
    {
      "id": "reviewed-prompt-injection",
      "name": "Reviewed prompt injection finding",
      "description": "An authorized test reproduced an instruction boundary failure.",
      "engineId": "promptfoo-adapter",
      "cleanCodeAttribute": "TRUSTWORTHY",
      "type": "VULNERABILITY",
      "severity": "MAJOR",
      "impacts": [{ "softwareQuality": "SECURITY", "severity": "MEDIUM" }]
    }
  ],
  "issues": [
    {
      "ruleId": "reviewed-prompt-injection",
      "primaryLocation": {
        "message": "Review the reproduced instruction boundary failure.",
        "filePath": "src/chatbot.ts"
      }
    }
  ]
}
```

The path and severity above are illustrative. Map only to a file that exists, is indexed, and is relevant to the finding; do not assign an arbitrary source location just to make an import succeed. Avoid copying attack prompts, target outputs, or secrets into issue messages.

Then run SonarScanner with the converted report path:

```bash
sonar-scanner -Dsonar.externalIssuesReportPaths=sonar-external-issues.json
```

This assumes the rest of your SonarQube project configuration and authentication are already set up. Passing `promptfoo-results.json` directly will not work.

### 2. Advanced Pipeline Configuration

In CI, give the eval and scanner distinct steps and credentials. Run the converter from a reviewed, version-controlled revision; validate its output and fail if conversion is incomplete or malformed. Reconcile each eligible reviewed finding with the imported issue count and report unmappable findings separately rather than silently dropping them. Restrict artifact access and retention because the original eval export may contain prompts, responses, test variables, and configuration.

Test both a known passing suite and a known failing suite against your actual gate. Confirm that the failing eval still blocks the pipeline even if the scanner import is unavailable or does not affect the selected gate metric.

### 3. Configure SonarQube

Use `sonar.externalIssuesReportPaths` to import the converted report. External rules are managed by the producing tool; they do not become ordinary SonarQube quality-profile rules. Check [SonarQube's external issue behavior](https://docs.sonarsource.com/sonarqube-server/2026.1/analyzing-source-code/importing-external-issues/about-external-issues) and the gate conditions available in your installed version before relying on them.

### 4. Jenkins Integration

Use separate Jenkins stages for the eval, reviewed conversion, SonarScanner, and final gate. Bind provider credentials only to the eval stage and the SonarQube token only to the scanner stage. Preserve and enforce the eval exit status even when later stages run to collect findings; do not archive the full eval report unless its contents and retention have been approved.

## Next Steps

See the [red team documentation](/docs/red-team/) for test generation and evaluation, and review the target and data destinations before running a scan.
