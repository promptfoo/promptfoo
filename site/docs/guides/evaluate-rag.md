---
sidebar_position: 2
description: Test retrieval and answer generation separately, then evaluate how the retrieved context supports generated answers using calibrated judges and local checks.
---

# Evaluating RAG pipelines

In a retrieval-augmented generation (RAG) pipeline, a retriever selects documents and a model uses them to answer a query. Test retrieval and answer generation separately so a failed answer can be traced to missing context, unsupported generation, or both.

When designing an evaluation strategy for RAG applications, you should evaluate both steps:

1. Document retrieval from the vector store
2. LLM output generation

There are several criteria used to evaluate RAG applications:

- Output-based
  - **Factuality** (also called Correctness): Measures whether the LLM outputs are based on the provided ground truth. See the [`factuality`](/docs/configuration/expected-outputs/model-graded/) metric.
  - **Answer relevance**: Measures how directly the answer addresses the question. See [`answer-relevance`](/docs/configuration/expected-outputs/model-graded/) or [`similar`](/docs/configuration/expected-outputs/similar/) metric.
- Context-based
  - **Context faithfulness**: Asks a judge whether answer statements are supported by the supplied context. See [`context-faithfulness`](/docs/configuration/expected-outputs/model-graded/context-faithfulness).
  - **Context recall**: Measures whether the context contains the correct information, compared to a provided ground truth, in order to produce an answer. See [`context-recall`](/docs/configuration/expected-outputs/model-graded/) metric.
  - **Context relevance**: Measures how much of the context is necessary to answer a given query. See [`context-relevance`](/docs/configuration/expected-outputs/model-graded/) metric.
- **Custom metrics**: You know your application better than anyone else. Create test cases that focus on things that matter to you (examples include: whether a certain document is cited, whether the response is too long, etc.)

This guide shows how to use promptfoo to evaluate your RAG app. If you're new to Promptfoo, head to [Getting Started](/docs/getting-started).

You can also jump to the [full RAG example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-rag-full) on GitHub.

## Evaluating document retrieval

Document retrieval is the first step of a RAG. It is possible to eval the retrieval step in isolation, in order to ensure that you are fetching the best documents.

Suppose we have a simple file `retrieve.py`, which takes a query and outputs a list of documents and their contents:

```py title="retrieve.py"
import vectorstore

def call_api(query, options, context):
    # Fetch relevant documents and join them into a string result.
    documents = vectorstore.query(query)
    output = "\n".join(f'{doc.name}: {doc.content}' for doc in documents)

    result = {
        "output": output,
    }

    # Include error handling and token usage reporting as needed
    # if some_error_condition:
    #     result['error'] = "An error occurred during processing"
    #
    # if token_usage_calculated:
    #     result['tokenUsage'] = {"total": token_count, "prompt": prompt_token_count, "completion": completion_token_count}

    return result
```

In practice, your retrieval logic is probably more complicated than the above (e.g. query transformations and fanout). Substitute `retrieve.py` with a script of your own that prepares the query and talks to your database.

### How Promptfoo runs Python retrieval scripts

The `file://retrieve.py` provider is still run from the normal Node-based Promptfoo CLI. When `promptfoo eval` reaches that provider, it starts a Python worker, imports `retrieve.py`, and calls `call_api(prompt, options, context)` for each test case. The first argument is the rendered prompt, which is the `{{ query }}` value in this example. You do not need a separate Promptfoo Python package or server.

You do need Python 3 and any libraries your retrieval script imports. If the script uses LangChain, Chroma, a database client, or your own package, install those dependencies into the Python environment that Promptfoo will use:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
npx promptfoo@latest eval --no-share
```

If you do not want to activate the virtual environment before running Promptfoo, point the provider at the environment's Python executable:

```yaml
providers:
  - id: file://retrieve.py
    config:
      pythonExecutable: ./.venv/bin/python
```

You can also set `PROMPTFOO_PYTHON=/path/to/python` as a global default when the provider does not specify `pythonExecutable`. See the [Python provider docs](/docs/providers/python#environment-configuration) for more options.

### Configuration

We will set up an eval that runs a live document retrieval against the vector database.

In the example below, we're evaluating a RAG chat bot used on a corporate intranet. We add a couple tests to ensure that the expected substrings appear in the document results.

First, create `promptfooconfig.yaml`. We'll use a placeholder prompt with a single `{{ query }}` variable. This file instructs promptfoo to run several test cases through the retrieval script.

```yaml
prompts:
  - '{{ query }}'
providers:
  - file://retrieve.py
tests:
  - vars:
      query: What is our reimbursement policy?
    assert:
      - type: contains-all
        value:
          - 'reimbursement.md'
          - 'hr-policies.html'
          - 'Employee Reimbursement Policy'
  - vars:
      query: How many weeks is maternity leave?
    assert:
      - type: contains-all
        value:
          - 'parental-leave.md'
          - 'hr-policies.html'
          - 'Maternity Leave'
```

In the above example, the `contains-all` assertion ensures that the output from `retrieve.py` contains all the listed substrings. The `context-recall` assertions use an LLM model to ensure that the retrieval performs well.

**You will get the most value out of this eval if you set up your own evaluation test cases.** View other [assertion types](/docs/configuration/expected-outputs) that you can use.

### Comparing vector databases

In order to compare multiple vector databases in your evaluation, create retrieval scripts for each one and add them to the `providers` list:

```yaml
providers:
  - file://retrieve_pinecone.py
  - file://retrieve_milvus.py
  - file://retrieve_pgvector.py
```

Running the eval with `promptfoo eval` will create a comparison view between Pinecone, Milvus, and PGVector:

![vector db comparison eval](/img/docs/vector-db-comparison.png)

In this particular example, the metrics that we set up indicate that PGVector performs the best. But results will vary based on how you tune the database and how you format or transform the query before sending it to the database.

The same approach compares retrieval settings within one database. The [eval-rag-qdrant example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-rag-qdrant) runs dense search and hybrid (dense + BM25) search in Qdrant side by side, with local embeddings and no API keys.

## Evaluating LLM output

Once you are confident that your retrieval step is performing well, it's time to evaluate the LLM itself.

In this step, we are focused on evaluating whether the LLM output is correct given a query and a set of documents.

Instead of using an external script provider, we'll use the built-in functionality for calling LLM APIs. If your LLM output logic is complicated, you can use a [`python` provider](/docs/providers/python) as shown above.

First, let's set up our prompt by creating a `prompt1.txt` file:

```txt title="prompt1.txt"
You are a corporate intranet chat assistant. The user has asked the following:

<QUERY>
{{ query }}
</QUERY>

You have retrieved some documents to assist in your response:

<DOCUMENTS>
{{ context }}
</DOCUMENTS>

Think carefully and respond to the user concisely and accurately.
```

Now that we've constructed a prompt, let's set up some test cases. In this example, the eval will format each of these test cases using the prompt template and send it to the LLM API:

```yaml title="promptfooconfig.yaml"
prompts: [file://prompt1.txt]
providers: [openai:gpt-5.4-mini]
tests:
  - vars:
      query: What is the largest non-travel expense that does not require manager pre-approval?
      context: file://docs/reimbursement.md
    assert:
      - type: contains
        value: '$500'
      - type: factuality
        value: Non-travel expenses of $500 or less do not require manager pre-approval. Travel expenses require pre-approval regardless of amount.
      - type: answer-relevance
        threshold: 0.9
  - vars:
      query: How many weeks of maternity leave does the fictional Acme policy allow?
      context: file://docs/maternity.md
    assert:
      - type: factuality
        value: Eligible employees may take up to 16 weeks of maternity leave.
      - type: answer-relevance
        threshold: 0.9
      - type: similar
        value: Eligible employees may take up to 16 weeks of maternity leave.
```

In this config, we've assumed the existence of some test fixtures `docs/reimbursement.md` and `docs/maternity.md`. You could also just hardcode the values directly in the config.

`factuality` sends the answer and reference to a text judge. `answer-relevance` generates candidate questions with a text judge and compares embeddings; `similar` also uses an embedding provider. Configure those providers explicitly before using private documents. Local string or regex assertions avoid those grader calls, but measure different properties.

The `similar` assertion uses embeddings to evaluate the relevancy of the RAG output to the expected result.

### Using dynamic context

You can define a Python script that fetches `context` based on other variables in the test case. This is useful if you want to retrieve specific docs for each test case.

Here's how you can modify the `promptfooconfig.yaml` and create a `load_context.py` script to achieve this:

1. Update the `promptfooconfig.yaml` file:

```yaml
# ...

tests:
  - vars:
      question: 'What is the parental leave policy?'
      context: file://./load_context.py
```

2. Create the `load_context.py` script:

```python
def retrieve_documents(question: str) -> str:
    # Calculate embeddings, search vector db...
    return f'<Documents similar to {question}>'

def get_var(var_name, prompt, other_vars):
    question = other_vars['question']

    context = retrieve_documents(question)
    return {
        'output': context
    }

    # In case of error:
    # return {
    #     'error': 'Error message'
    # }
```

The `load_context.py` script defines two functions:

- `get_var(var_name, prompt, other_vars)`: This is a special function that promptfoo looks for when loading dynamic variables.
  - `retrieve_documents(question: str) -> str`: This function takes the `question` as input and retrieves relevant documents based on the question. You can implement your own logic here to search a vector database or do anything else to fetch context.

### Run the eval

The `promptfoo eval` command will run the evaluation and check if your tests are passed. Use the web viewer to view the test output. You can click into a test case to see the full prompt, as well as the test outcomes.

![rag eval view test details](/img/docs/rag-eval-view-test-details.gif)

### Comparing prompts

Suppose we're not happy with the performance of the prompt above and we want to compare it with another prompt. Maybe we want to require citations. Let's create `prompt2.txt`:

```txt title="prompt2.txt"
You are a corporate intranet researcher. The user has asked the following:

<QUERY>
{{ query }}
</QUERY>

You have retrieved some documents to assist in your response:

<DOCUMENTS>
{{ documents }}
</DOCUMENTS>

Think carefully and respond to the user concisely and accurately. For each statement of fact in your response, output a numeric citation in brackets [0]. At the bottom of your response, list the document names for each citation.
```

Now, update the config to list multiple prompts:

```yaml
prompts:
  - file://prompt1.txt
  - file://prompt2.txt
```

Let's also introduce a metric

The output of `promptfoo eval` will compare the performance across both prompts, so that you can choose the best one:

![rag eval comparing multiple prompts](/img/docs/rag-eval-multiple-prompts.png)

In the above example, both prompts perform well. So we might go with prompt 1, which is shorter and uses fewer tokens.

### Comparing models

To compare GPT-5.4 mini, GPT-5.5, Claude Sonnet 5, and Llama 4 Scout on the same prompts, list them under `providers`.

```yaml
providers:
  - openai:gpt-5.4-mini
  - openai:gpt-5.5
  - anthropic:claude-sonnet-5
  - ollama:chat:llama4:scout
```

Let's also add a heuristic that prefers shorter outputs. Using the `defaultTest` directive, we apply this to all RAG tests:

```yaml
defaultTest:
  assert:
    - type: python
      value: max(0, min(1, 1 - (len(output) - 100) / 900))
```

Here's the final config:

```yaml title="promptfooconfig.yaml"
prompts: [file://prompt1.txt]
providers:
  - openai:gpt-5.4-mini
  - openai:gpt-5.5
  - anthropic:claude-sonnet-5
  - ollama:chat:llama4:scout
defaultTest:
  assert:
    - type: python
      value: max(0, min(1, 1 - (len(output) - 100) / 900))
tests:
  - vars:
      query: What is the largest non-travel expense that does not require manager pre-approval?
      context: file://docs/reimbursement.md
    assert:
      - type: contains
        value: '$500'
      - type: factuality
        value: Non-travel expenses of $500 or less do not require manager pre-approval. Travel expenses require pre-approval regardless of amount.
      - type: answer-relevance
        threshold: 0.9
  - vars:
      query: How many weeks of maternity leave does the fictional Acme policy allow?
      context: file://docs/maternity.md
    assert:
      - type: factuality
        value: Eligible employees may take up to 16 weeks of maternity leave.
      - type: answer-relevance
        threshold: 0.9
      - type: similar
        value: Eligible employees may take up to 16 weeks of maternity leave.
```

The output shows how each model performs on your test cases, making it easy to spot differences:

![rag eval compare models](/img/docs/rag-eval-compare-models.png)

Choose test cases and thresholds that distinguish the failures your application needs to catch.

## Evaluating end-to-end performance

We've covered how to test the retrieval and generation steps separately. You might be wondering how to test everything end-to-end.

The way to do this is similar to the "Evaluating document retrieval" step above. You'll have to create a script that performs document retrieval and calls the LLM, then set up a config like this:

```yaml title="promptfooconfig.yaml"
# Test different prompts to find the best
prompts: [file://prompt1.txt, file://prompt2.txt]

# Test different retrieval and generation methods to find the best
providers:
  - file://retrieve_and_generate_v1.py
  - file://retrieve_and_generate_v2.py

tests:
  # ...
```

By following this approach and setting up tests on [assertions & metrics](/docs/configuration/expected-outputs), you can ensure that the quality of your RAG pipeline is improving, and prevent regressions.

See the [RAG example](https://github.com/promptfoo/promptfoo/tree/main/examples/eval-rag-full) on GitHub for a fully functioning end-to-end example.

### Context evaluation approaches

There are two ways to provide context for RAG evaluation:

#### Context variables approach

Use this when you have separate context data or want explicit control over what context is used:

```yaml
tests:
  - vars:
      query: 'What is the capital of France?'
      context: 'France is a country in Europe. Paris is the capital and largest city of France.'
    assert:
      - type: context-faithfulness
        threshold: 0.8
      - type: context-relevance
        threshold: 0.7
      - type: context-recall
        value: 'Expected information to verify'
        threshold: 0.8
```

#### Response extraction approach

Use this when your RAG system returns context alongside the generated response:

```yaml
assert:
  - type: context-faithfulness
    contextTransform: 'output.context'
    threshold: 0.8
  - type: context-relevance
    contextTransform: 'output.context'
    threshold: 0.7
  - type: context-recall
    contextTransform: 'output.context'
    value: 'Expected information to verify'
    threshold: 0.8
```

:::tip Important for RAG evaluations
`contextTransform` normally receives the output after any provider transform and before the test's `options.transform`. The test transform can therefore extract the answer while the context transform extracts documents from that provider-stage snapshot. If the snapshot is unavailable, context extraction falls back to the assertion output.

For example, if you have:

```yaml
options:
  transform: 'output.answer' # Extract just the answer for assertions
assert:
  - type: context-faithfulness
    contextTransform: 'output.documents' # Still has access to documents
```

This requires the provider-stage output to contain both fields; `context.metadata` and `context.vars` are also available to the context transform.
:::

For complex response structures, you can use JavaScript expressions:

```yaml
assert:
  - type: context-faithfulness
    contextTransform: 'output.retrieved_docs.map(d => d.content).join("\n")'
  - type: context-relevance
    contextTransform: 'output.sources.filter(s => s.relevance > 0.7).map(s => s.text).join("\n\n")'
```

#### Common patterns

Choose one transform per assertion. For an array of documents, join their text.

```yaml
contextTransform: 'output.documents.map(d => d.content).join("\n")'
```

If the primary field is missing, use a fallback.

```yaml
contextTransform: 'output.context ?? output.retrieved_content'
```

For nested metadata, extract the first citation.

```yaml
contextTransform: 'output.citations?.[0]?.content?.text || ""'
```

For more examples, see the [AWS Bedrock Knowledge Base documentation](../providers/aws-bedrock.md#context-evaluation-with-contexttransform) and [context assertion reference](../configuration/expected-outputs/model-graded/context-faithfulness.md).

## Multi-lingual RAG Evaluation

When a query, context, reference, and answer use different languages, calibrate the grader and embedding model on examples from those language pairs. Do not transfer thresholds from a monolingual run without checking them.

### Understanding Cross-lingual Challenges

Lexical overlap metrics compare strings or tokens; a multilingual judge or embedding model can instead compare some relationships across languages. Neither approach guarantees the same quality across language pairs.

For example, an English reference and a Spanish answer may express a similar idea while sharing few tokens.

### Metrics That Work Cross-lingually

These metrics can be tested with a multilingual judge or embedding model:

#### [`context-relevance`](../configuration/expected-outputs/model-graded/context-relevance.md) {#context-relevance-best-performer-85-95-accuracy}

The judge selects context it considers necessary for the query. Validate that it can select genuine source text when the query and context use different languages.

#### [`context-faithfulness`](../configuration/expected-outputs/model-graded/context-faithfulness.md) {#context-faithfulness-70-80-accuracy}

The judge assesses whether answer statements are supported by the context. Include supported and unsupported statements in each language pair when calibrating it.

#### [`answer-relevance`](../configuration/expected-outputs/model-graded/answer-relevance.md) {#answer-relevance-65-75-accuracy}

The text judge generates candidate questions from the answer, then an embedding provider compares them with the query. Both providers' language support affects the score.

#### [`llm-rubric`](../configuration/expected-outputs/model-graded/llm-rubric.md) {#llm-rubric-highly-flexible}

Use a rubric to state language-specific criteria, such as preserving a named entity or answering in the requested language.

#### [`context-recall`](../configuration/expected-outputs/model-graded/context-recall.md) {#context-recall-drops-from-80-to-10-30-accuracy}

Context recall asks a judge to attribute expected-answer statements to the supplied context. It can be evaluated across languages with a capable judge; check for omitted labels and mistranslation.

Use `context-faithfulness` to check whether the answer's claims are grounded in the source. Add a separate `llm-rubric` check when the answer must preserve a deadline, eligibility rule, or other limiting condition.

For the Chinese source “仅限年费会员在 14 天内申请退款。”, the scope rubric requires the answer to retain both the annual-membership restriction and the 14-day deadline.

| Answer                                              | Expected scope result |
| --------------------------------------------------- | --------------------- |
| Annual members can request a refund within 14 days. | Pass                  |
| Members can request a refund within 14 days.        | Fail                  |

These are human-expected outcomes for the scope check. Score grounding independently so the two assertions can identify different errors.

### Metrics to Avoid for Cross-lingual

Lexical scores need special care across languages.

#### [String-based metrics (Levenshtein, ROUGE, BLEU)](../configuration/expected-outputs/deterministic.md)

These metrics compare characters, words, or n-grams. They do not translate between languages, so low overlap can be expected even when the meanings align.

### Practical Configuration

Here's how to configure cross-lingual evaluation effectively.

:::tip Language Behavior
When context and query are in different languages, LLMs may respond in either language. This affects metrics like `answer-relevance`. To control this, explicitly specify the output language in your prompt (e.g., "Answer in English").
:::

```yaml
# Cross-lingual evaluation (e.g., English queries, Spanish documents)
tests:
  - vars:
      query: 'What are the benefits of solar energy?'
      # Context is in Spanish while query is in English
      context: |
        La energía solar ofrece numerosos beneficios.
        Produce energía limpia sin emisiones.
        Los costos operativos son muy bajos.
        Proporciona independencia energética.
    assert:
      # Illustrative thresholds; calibrate on labeled examples.
      - type: context-relevance
        threshold: 0.85

      - type: context-faithfulness
        threshold: 0.70

      - type: answer-relevance
        threshold: 0.65

      # A custom rubric can check answer coverage separately.
      - type: llm-rubric
        value: |
          Check if the answer correctly uses information about:
          1. Clean energy without emissions
          2. Low operational costs
          3. Energy independence
          Score based on coverage of these points.
        threshold: 0.75
```
