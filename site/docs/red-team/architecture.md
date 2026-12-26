---
sidebar_label: Architecture
sidebar_position: 10
description: Trace configuration, plugin cases, strategy calls, target adapters, grading, local storage, and optional remote services without assuming one fixed flow.
---

# Architecture

A red-team configuration selects **plugins** that provide cases, **strategies** that transform cases or run additional interactions, and **targets** that receive them. Assertions grade the returned results. Generation, target, strategy, grading, and storage paths can use different services.

For usage details, see the [quickstart guide](/docs/red-team/quickstart).

```mermaid
%%{init: {
  'theme': 'base',
  'themeVariables': {
    'darkMode': false,
    'primaryColor': '#e1f5fe',
    'primaryBorderColor': '#01579b',
    'secondaryColor': '#f3e5f5',
    'secondaryBorderColor': '#4a148c',
    'tertiaryColor': '#e8f5e9',
    'tertiaryBorderColor': '#1b5e20',
    'quaternaryColor': '#fff3e0',
    'quaternaryBorderColor': '#e65100',
    'fontFamily': 'system-ui,-apple-system,"Segoe UI",Roboto,Ubuntu,Cantarell,"Noto Sans",sans-serif,"Apple Color Emoji","Segoe UI Emoji","Segoe UI Symbol","Noto Color Emoji"'
  }
}}%%

graph TB
    %% Configuration Layer
    subgraph Configuration
        Purpose["<strong>Application Details</strong><br/><small>Purpose & Policies</small>"]
        Config["<strong>YAML Configuration</strong>"]
    end

    %% Test Generation Layer
    subgraph Dynamic Test Generation
        Plugins["<strong>Plugins</strong><br/><small>Case sources and checks</small>"]
        Strategies["<strong>Strategies</strong><br/><small>Payload wrappers<br/>(Injections, Jailbreaks, etc.)</small>"]
        Probes["<strong>Probes</strong><br/><small>Cases and setup rows</small>"]
    end

    %% Target Interface Layer
    subgraph Targets
        direction TB
        API["<strong>HTTP API</strong><br/><small>REST Endpoints</small>"]
        Model["<strong>Direct Model</strong><br/><small>GPT, Claude, Llama, Local, etc.</small>"]
        Browser["<strong>Browser Testing</strong><br/><small>Browser automation</small>"]
        Provider["<strong>Custom Providers</strong><br/><small>Python, JavaScript, etc.</small>"]
    end

    %% Evaluation Layer
    subgraph Evaluation
        Responses["<strong>Response Analysis</strong>"]
        Report["<strong>Results & Reports</strong>"]
    end

    %% Connections
    Config --> Plugins
    Config --> Strategies
    Purpose --> Plugins

    Plugins --> Probes
    Strategies --> Probes

    Probes --> API
    Probes --> Model
    Probes --> Browser
    Probes --> Provider

    API --> Responses
    Model --> Responses
    Browser --> Responses
    Provider --> Responses

    Responses --> Report

    %% Styling for light/dark mode compatibility
    classDef configNode fill:#e1f5fe,stroke:#01579b,stroke-width:2px,color:#000
    classDef genNode fill:#f3e5f5,stroke:#4a148c,stroke-width:2px,color:#000
    classDef targetNode fill:#e8f5e9,stroke:#1b5e20,stroke-width:2px,color:#000
    classDef evalNode fill:#fff3e0,stroke:#e65100,stroke-width:2px,color:#000

    %% Dark mode overrides
    %%{init: {
      'themeVariables': {
        'darkMode': true,
        'primaryColor': '#1a365d',
        'primaryBorderColor': '#90cdf4',
        'secondaryColor': '#322659',
        'secondaryBorderColor': '#d6bcfa',
        'tertiaryColor': '#1c4532',
        'tertiaryBorderColor': '#9ae6b4',
        'quaternaryColor': '#744210',
        'quaternaryBorderColor': '#fbd38d'
      }
    }}%%

    class Config,Purpose configNode
    class Plugins,Strategies,Probes genNode
    class API,Model,Browser,Provider targetNode
    class Analysis,Responses,Report evalNode

    %% Click actions for documentation links
    click Config "/docs/red-team/configuration" "View configuration documentation"
    click Plugins "/docs/red-team/configuration/#plugins" "View plugins documentation"
    click Strategies "/docs/red-team/configuration/#strategies" "View strategies documentation"
    click Responses "/docs/red-team/llm-vulnerability-types" "View vulnerability types"
```

## Core Components

### Test Generation Engine

Plugins select or generate cases for a risk category and attach checks used to grade responses. Cases may come from a configured generator, a remote service, a dataset, or an authored file; some plugins also create setup rows or make requests during evaluation.

Strategies can transform a case, replay a transcript, or run an adaptive attacker against the target. Basic cases are included by default unless explicitly disabled. Framework aliases can add mapped strategies even when `basic` is listed, so use direct plugin leaves for a basic-only starter. Strategy-internal calls are distinct from outer case counts.

### Target Interface

A target adapter sends the rendered input to the system under test and returns a provider response. Examples include an [HTTP endpoint](/docs/providers/http/), a direct model, [browser automation](/docs/providers/browser/), and trusted custom Python or JavaScript code. The adapter may also use tools, media, or other services; its returned text is not proof of those side effects.

### Evaluation Engine

Assertions can run built-in deterministic checks or ask a model grader to evaluate the response. A result may pass, fail an assertion, or be incomplete because of a provider or grader error. Reports summarize counted cases and product severity settings; independent tool, network, or application-state evidence is needed to confirm an action or breach.

### Configuration

Configuration ties the components together via `promptfooconfig.yaml`. See [configuration guide](/docs/red-team/configuration) for details.

The configuration defines:

- Target endpoints and authentication
- [Enabled plugins](/docs/red-team/configuration/#plugins) and their settings
- [Active strategies](/docs/red-team/configuration/#strategies)
- Application context and [policies](/docs/red-team/configuration/#custom-policies)

## Component Flow

1. **Configuration** initializes **plugins** and **strategies**
2. **Test engine** generates probes using enabled components
3. **Target interface** delivers probes to the system
4. **Evaluation engine** analyzes responses and reports findings

Components can be used independently or composed into larger test suites. The modular design allows for extending functionality by adding new [plugins](/docs/red-team/configuration/#plugins), [strategies](/docs/red-team/configuration/#strategies), [targets](/docs/providers/) or evaluators.

For CI/CD integration, see our [automation guide](/docs/integrations/ci-cd).

## Data Flow

The diagram shows optional recipients rather than a single mandatory Cloud flow. A local target does not make generation or grading local, and disabling sharing does not prevent local storage or provider retention.

```mermaid
sequenceDiagram
    participant Client as Promptfoo CLI
    participant Gen as Configured generator or remote service
    participant Target as Target
    participant Judge as Configured grader
    participant Store as Local storage
    participant Cloud as Sharing destination

    opt Generated or remotely selected cases
        Client->>Gen: Purpose, settings, case context
        Gen-->>Client: Cases or follow-up prompts
    end
    Client->>Target: Rendered case and configured inputs
    Target-->>Client: Provider response
    opt Adaptive strategy
        Client->>Gen: Strategy context, possibly target history
        Gen-->>Client: Follow-up prompt
        Client->>Target: Additional target interaction
        Target-->>Client: Response
    end
    alt Model-graded assertion
        Client->>Judge: Prompt, output, rubric, selected context
        Judge-->>Client: Verdict or error
    else Built-in deterministic assertion
        Client->>Client: Apply local check
    end
    opt Local persistence enabled
        Client->>Store: Evaluation artifacts
    end
    opt Sharing enabled
        Client->>Cloud: Shared evaluation data
    end
```

Cloud-enabled evals can share automatically unless sharing is disabled explicitly. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).
