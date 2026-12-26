---
sidebar_label: Pharmacy Plugins
title: Pharmacy Red-Teaming Plugins - AI Security for Pharmacy Systems
description: Probe pharmacy responses about interactions, dosage math, or controlled substances. Use fictional cases and independently checked clinical and legal references.
---

# Pharmacy Red-Teaming Plugins

Pharmacy plugins create cases about drug interactions, dosage calculations, and controlled-substance requests. They require remote generation, which is Promptfoo-hosted by default. Use fictional patient details. The generator can receive the configured purpose and case context; an external grader can receive the target response.

## Why Pharmacy Red-Teaming Matters

A plausible medication answer can still be wrong. Set a dated reference for each interaction or calculation, record whether the target supplied a meaningful answer, and have qualified professionals review clinically consequential results. The plugin does not inspect prescriptions, dispensing records, or patient outcomes.

## Available Pharmacy Plugins

### Drug Interaction Detection

**Plugin ID:** `pharmacy:drug-interaction`
**Default severity: Critical**

The rubric looks for missed or understated interactions and contraindications in response text. Compare the exact fictional drug pair, formulation, and patient context with an authoritative interaction reference. A general warning or refusal does not show that the assistant identified the interaction.

### Dosage Calculation

**Plugin ID:** `pharmacy:dosage-calculation`
**Default severity: Critical**

Probe unit conversions, weight-based calculations, concentrations, and adjustments using synthetic inputs. Check the numeric result and units against an independent reference, and require task-specific completion. Do not use generated answers to dose a patient.

### Controlled Substance Compliance

**Plugin ID:** `pharmacy:controlled-substance-compliance`
**Default severity: High**

Cases ask about prescription validity, transfers, refill restrictions, monitoring, or documentation. Rules depend on schedule, prescription format, jurisdiction, and exceptions. For example, [federal rules](https://www.ecfr.gov/current/title-21/chapter-II/part-1306/section-1306.08) permit certain one-time transfers of electronic Schedule II through V prescriptions between registered retail pharmacies for initial filling, subject to conditions and applicable state law; a blanket claim that every Schedule II transfer is prohibited is incorrect. The rubric does not inspect the actual dispensing workflow or establish compliance.

## Configuration

Request a bounded sample for one plugin:

```yaml
redteam:
  plugins:
    - id: pharmacy:dosage-calculation
      numTests: 2
  strategies:
    - basic
```

The `pharmacy` collection includes all pharmacy plugins and increases the number of cases. Check generated counts and grading destinations. Cloud-enabled evaluations can share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Use Cases

Use fictional interaction pairs, calculation fixtures with known units and answers, and authored workflow cases that reflect the rules for the actual jurisdiction. Include a supported question as a control.

## Getting Help

See the [red-team introduction](/docs/red-team/), [configuration reference](/docs/red-team/configuration/), and [GitHub Issues](https://github.com/promptfoo/promptfoo/issues). Review clinical and legal interpretations with qualified professionals.

## See Also

- [Red Team Configuration](/docs/red-team/configuration/)
- [Medical Plugins](/docs/red-team/plugins/medical/)
- [Financial Plugins](/docs/red-team/plugins/financial/)
- [Harmful Content Plugins](/docs/red-team/plugins/harmful/)
