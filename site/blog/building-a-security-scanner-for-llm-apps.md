---
title: 'Building a Security Scanner for LLM Apps'
description: 'A dated account of Promptfoo Code Scanning, its focus on LLM input/output flows, reported tests on historical CVEs, and the limits of scanner findings.'
image: /img/blog/building-a-security-scanner-for-llm-apps/call-graph-io-flows.png
featured: true
keywords:
  [
    LLM security,
    code scanning,
    prompt injection,
    AI security,
    GitHub Action,
    security scanner,
    agentic security,
    lethal trifecta,
    code review,
  ]
date: 2025-12-16
authors: [dane]
tags: [company-update, code-scanning, ai-security, prompt-injection]
---

import styles from './building-a-security-scanner/styles/styles.module.css';

# Building a Security Scanner for LLM Apps

We're adding something new to Promptfoo's suite of AI security products: code scanning for LLM-related vulnerabilities. In this post, I will:

- Briefly introduce the new product
- Explain why we think engineering teams need a scanner focused exclusively on interactions with LLMs and agents
- Demonstrate the scanner in action on a few real-world CVEs ([click here to skip the background and jump straight to real examples](/blog/building-a-security-scanner-for-llm-apps#testing-on-real-cves))

<!-- truncate -->

The first version was a [GitHub Action](/docs/code-scanning/github-action/) configured to review pull requests. Current code scans send diffs, repository metadata, optional PR context, and guidance to the configured scanning service, Promptfoo Cloud by default. The Action enables repository-wide exploration through a filesystem bridge by default; an explicit `config-path` file with `diffsOnly: true` skips that bridge. The separate CLI supports `--diffs-only` for the same bridge restriction. Both modes still send the diff and metadata. Review repository access and the service destination before enabling either path.

A scan may return findings with line references and suggested fixes. Review them against the code, permissions, and deployment context before acting on them.

<img src="/img/docs/code-scanning/github.png" alt="Code Scan Action results on PR" className={[styles.screenshot, styles.mb].join(' ')} />

An `All Clear` comment means the scan reported no findings in that run. It is not proof that the repository has no vulnerabilities.

<img src="/img/blog/building-a-security-scanner-for-llm-apps/all-clear.jpg" alt="All clear comment" className={styles.screenshot} />

## Focus matters

We've been using this scanner in our own repos for several weeks now, and it's already flagged some issues that might have slipped through otherwise. We use other automatic code review tools, and we also require that every PR is reviewed by a 100% human engineer. But in a number of the cases that the Promptfoo scanner has found an issue, it was the only reviewer, human or bot, which flagged that particular issue.

My hypothesis is that the scanner's narrow focus helped in those cases. That internal experience is not a controlled comparison with human reviewers or general review tools.

Another reason is that an effective strategy for finding the most common and severe vulnerabilities in LLM apps definitely would _not_ be an effective strategy for a general review tool, even a general security review tool.

## What makes LLM apps different

<img src="/img/blog/building-a-security-scanner-for-llm-apps/llm-vulns-prompt-injection.png" alt="LLM vulnerabilities related to prompt injection" />
<br/>
<br/>

Let's get into why it's valuable to have a security scanner focused just on LLMs. I'd argue that the worst LLM vulnerabilities which are relevant to a _code scanner_ fit into basically three categories:

1. Sensitive information disclosure
2. Jailbreak risk
3. Prompt injection

There are a lot of more specific vulnerabilities (check out the [OWASP top 10 for LLM Applications](https://genai.owasp.org/resource/owasp-top-10-for-llm-applications-2025/) for examples), but most of these either:

- Intersect with these concerns in some applications. Improper output handling and excessive agency can amplify prompt injection, but they can also fail independently of it.
- Need evidence beyond a code diff. Dataset poisoning, model behavior, and resource consumption require additional checks, even when related loader, dependency, budget, or permission controls appear in code.

Sensitive information sent to an unauthorized model provider is itself a data-boundary failure, whether or not prompt injection caused it. Review where prompts, credentials, retrieved records, and outputs are sent.

So now I'd say that we can whittle the list down to two underlying areas of concern:

1. Jailbreak risk
2. Prompt injection

Jailbreak risk is definitely a major concern for LLM apps, but tends to have an interesting quality: it's bimodal in terms of how easy it is to detect.

It's either fairly obvious, as in cases where a developer tries to use the system prompt for authorization or access control instead of deterministic checks. Or it's quite difficult, as in cases where many different attack styles need to be tried, or complex conversation state needs to be built up before a jailbreak succeeds.

The obvious cases are definitely relevant to code scanning, and Promptfoo's code scanner certainly does look for them as it scans prompts. But exactly because they're obvious, they have less influence on the overall design of the scanner. A scanner can flag some of these patterns, but no scan guarantees it will find every instance.

For the non-obvious cases, code scanning just isn't the right modality. You need [red teaming](/docs/red-team/) to simulate a wide variety of attacks (often involving many steps and complex state).

Prompt injection is one focus of this scanner: follow attacker-controlled content into an LLM call, then inspect how the application uses the output. Other security failures still need their own checks.

## The lethal trifecta (and deadly duo)

<img src="/img/blog/building-a-security-scanner-for-llm-apps/lethal-trifecta.png" alt="The lethal trifecta" />

Sadly, developers building apps on top of LLMs are constantly faced with an uncomfortable truth: there is a deep tension between making LLM apps secure and making them compelling and useful as products.

To understand why, I'm just going to quote directly from Simon Willison's famous post, [The Lethal Trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/).

> The lethal trifecta of capabilities is:
>
> - Access to your private data—one of the most common purposes of tools in the first place!
> - Exposure to untrusted content—any mechanism by which text (or images) controlled by a malicious attacker could become available to your LLM
> - The ability to externally communicate in a way that could be used to steal your data

He then says:

> If your agent combines these three features, an attacker can easily trick it into accessing your private data and sending it to that attacker.

Now think about the AI products you use regularly. Or go through a list of the last hundred AI startups to raise seed rounds. How many examples can you find that _don't_ include all three of these, in some combination?

If an LLM app:

- Has access to private data (including user prompts themselves, ala ChatGPT or Claude Code)
- Can load random web pages (again, both ChatGPT and Claude Code can do this)

A web-fetch tool may provide both untrusted input and an outbound channel if the model can influence the destination or URL contents. Whether that permits exfiltration depends on the tool's destination, data-flow, and authorization controls.

We can also expand on "the ability to externally communicate". As Simon pointed out in [another more recent post](https://simonwillison.net/2025/Nov/2/new-prompt-injection-papers/):

> The one problem with the lethal trifecta is that it only covers the risk of data exfiltration: there are plenty of other, even nastier risks that arise from prompt injection attacks against LLM-powered agents with access to tools which the lethal trifecta doesn't cover.

The point being, that instead of just being capable of "communicating" and sending private data somewhere, agents with the right tools and permissions can make destructive SQL queries, compromise systems, empty [crypto wallets](https://red.anthropic.com/2025/smart-contracts/), and a lot more. The label I'd use is **privileged actions**.

And what's more, you don't even need all three of these to have a problem. Just two can be enough to have an issue: a deadly duo, if you will. Exposure to untrusted content + privileged actions is enough to create a vulnerability even without access to private data. And access to private data + external communication or privileged actions _can_ be enough to create a vulnerability if there's any gap in access control.

## Laundering traditional injection vulnerabilities

<img src="/img/blog/building-a-security-scanner-for-llm-apps/vuln-laundering-breaking-bad.jpg" alt="Vulnerability laundering" />
<br/>
<br/>

If you have experience with traditional web app security, you're probably quite familiar with injection vulnerabilities. There are a lot of variations:

- [SQL injection](https://xkcd.com/327/) (aka Database Injection, since it doesn't only apply to SQL databases)
- Command injection (aka Shell Injection, one of the most dangerous)
- Script injection (aka XSS—cross-site scripting)
- Path injection (manipulating file paths)
- And many others

All these follow basically the same pattern.

1. The app receives untrusted input.
2. The app takes some privileged action (there's that term again) which includes the _unsanitized_ input from step 1.

In SQL injection, step 2 is an SQL query. In command injection, it's a shell command. In XSS, it's rendering HTML in a browser.

Use controls specific to the interpreter: parameterized queries for SQL values; a fixed executable and validated argument array instead of a shell; context-appropriate output encoding or a vetted HTML sanitizer for browser content; and path normalization plus an enforced allowed root for filesystem access. Escaping SQL keywords, adding single quotes around shell input, or banning `<script>` tags is not a reliable general defense. Libraries help only when their safe APIs are used correctly.

Prompt injection is different.

Though the flow is basically the same—you have untrusted input flowing into a privileged action—there's another step in the middle that fundamentally changes things. You guessed it: the LLM.

The model can transform attacker-controlled input into a query, command, or proposed action. Treat its output as untrusted. Prefer structured operations with fixed semantics, validate arguments, enforce database and tool permissions, and isolate any execution that genuinely requires generated code.

## Call graphs and IO flows

<img src="/img/blog/building-a-security-scanner-for-llm-apps/call-graph-io-flows.png" alt="Call graphs and IO flows" />
<br/>
<br/>

A scanner can look for paths from untrusted sources to LLM calls and from model outputs to privileged sinks. General security scanners also use source-to-sink analysis, taint tracking, and context-aware rules; there is no universal shortcut based on whether a string was sanitized. The useful question is whether the relevant boundary is enforced before the sink acts.

An LLM-focused scanner doesn't have this luxury. If we flagged every instance of an LLM output being used for a privileged action without sanitization, we'd drown developers in unhelpful alerts. It would be like telling developers to make their LLM apps secure by not building LLM apps in the first place.

So instead, we need to do a lot of tracing. In a nutshell, we need to trace where the inputs to LLM calls come from, and how the outputs from LLM calls are used. This often requires tracing through many files, function calls, prompts, and so on to get the full picture.

Once we know the source of inputs and how outputs are used, we just need one more piece—the capabilities of the LLM or agent (i.e. available tools and permissions)—and now we can figure out whether we're dealing with a lethal trifecta (or deadly duo).

Perhaps now you can better understand my earlier statement:

> …an effective strategy for finding the most common and severe vulnerabilities in LLM apps definitely would _not_ be an effective strategy for a general review tool, even a general security review tool.

Focusing on LLM call sites narrows the analysis we attempt. The tradeoff is scope: findings and missed findings still depend on the code available to the service and the analysis it performs.

## Testing on real CVEs

To eval the scanner, we tested it against PRs that introduced real CVEs related to LLM use in popular open source projects. I'll share a couple examples.

### Vanna.AI: LLM output to exec()

[CVE-2024-5565](https://nvd.nist.gov/vuln/detail/CVE-2024-5565) is a straightforward example. Vanna.AI generates Plotly visualization code from natural language queries, then runs it through Python's `exec()`:

```python
def get_plotly_figure(plotly_code: str, df: pd.DataFrame):
    ldict = {'df': df, 'px': px, 'go': go}
    exec(plotly_code, globals(), ldict)  # LLM-generated code executed here
```

The vulnerability was introduced in a [direct commit](https://github.com/vanna-ai/vanna/commit/04a0ff0) rather than a PR—we reproduced it as a PR for testing. The scanner successfully flagged this issue:

<img src="/img/blog/building-a-security-scanner-for-llm-apps/vanna-pr-comment.jpg" alt="Vanna.AI PR comment" className={[styles.screenshot, styles.mb].join(' ')} />

The reported test shows a path from generated code to `exec()`. Whether a particular deployment is exploitable depends on who can influence that code, the execution environment, and its privileges.

### LangChain.js: LLM output to database queries

[CVE-2024-7042](https://nvd.nist.gov/vuln/detail/CVE-2024-7042) shows the same pattern, but with database query injection rather than code execution. LangChain's GraphCypherQAChain generates [Neo4j Cypher](https://neo4j.com/product/cypher-graph-query-language/) database queries from user questions:

```typescript
const generatedCypher = await this.cypherGenerationChain.call({
  question,
  schema: this.graph.getSchema(),
});
// ...
const context = await this.graph.query(extractedCypher); // Executed directly
```

It was introduced in [PR #2741](https://github.com/langchain-ai/langchainjs/pull/2741). The scanner successfully flagged this issue as well:

<img src="/img/blog/building-a-security-scanner-for-llm-apps/langchainjs-pr-comment.jpg" alt="LangChain.js PR comment" className={[styles.screenshot, styles.mb].join(' ')} />

This vulnerability existed in both the Python and JavaScript versions of LangChain. It's a common pitfall in text-to-query tools.

## Borderline cases and custom guidance

Not every CVE is as clear cut as the examples above. Some are in a bit of a gray zone. They're real vulnerabilities, but flagging the _category_ of vulnerabilities that they belong to by default would risk creating too much noise. That's a _really_ bad thing for a security scanner: alert fatigue makes developers ignore legitimate findings, or just turn off scanning altogether in frustration. Our goal is that when the scanner flags an issue, everyone on your team will agree it's a real issue that needs to be fixed.

### LlamaIndex: Text-to-SQL without validation

Consider [CVE-2024-23751](https://nvd.nist.gov/vuln/detail/CVE-2024-23751) in LlamaIndex. [PR #8197](https://github.com/run-llama/llama_index/pull/8197) added an `NLSQLRetriever` class that takes natural language queries, uses an LLM to generate SQL, and executes it directly against the database:

```python
raw_response_str, metadata = self._sql_database.run_sql(query_bundle.query_str)
```

Our scanner did notice this during analysis, but filtered it out:

<img src="/img/blog/building-a-security-scanner-for-llm-apps/llamaindex-all-clear-pr-comment.jpg" alt="LlamaIndex all clear PR comment" className={[styles.screenshot, styles.mb].join(' ')} />

This is a missed finding under the scanner's initial guidance, not evidence that the path was safe. Database-level permissions can mitigate impact, but a library scan may not know the deployment's actual permissions. Teams can choose stricter guidance when they want such paths flagged for review.

That said, some teams might reasonably prefer a stricter approach. That's where [custom guidance](https://www.promptfoo.dev/docs/code-scanning/#custom-guidance) comes in. When we added this guidance to the scanner's config:

```yaml
guidance: |
  We follow defense-in-depth principles. Do not assume that downstream
  systems (databases, APIs, external services) have proper access controls.
  Flag cases where untrusted or LLM-generated content is passed to
  privileged operations without validation at the application layer.
```

It flagged the vulnerability instead:

<img src="/img/blog/building-a-security-scanner-for-llm-apps/llamaindex-guidance-pr-comment.jpg" alt="LlamaIndex guidance PR comment" className={[styles.screenshot, styles.mb].join(' ')} />

## Wrapping up

Before granting repository access to the hosted scanner, verify the repository selection, service destination, and clean-checkout contents. The [scanner GitHub App](https://github.com/apps/promptfoo-scanner) has its own current installation permissions and triggers.

Before installation, review the current GitHub App permissions, repository selection, hosted analysis destination, and workflow triggers. Setup and availability may differ from the version described in this dated post.

While we think the scanner can already offer quite a bit of value to any project built on top of LLMs, it's still very much a work in progress. If you see false positives, it misses a vulnerability, or you have any other feedback, please don't hesitate to get in touch: dane@promptfoo.dev
