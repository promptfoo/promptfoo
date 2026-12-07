# integration-tau (Tau Simulated User Example)

Exercise a fictional airline agent with a hosted simulated user and local mock booking callbacks. The target is OpenAI Chat `gpt-4.1-mini`; the simulator is a separate Promptfoo-hosted conversation service. The config contains 33 personas despite its description saying 31. Only eight personas have rubric assertions; the other 25 produce ungraded conversations.

## Set up the tau benchmark wrapper

```bash
npx promptfoo@latest init --example integration-tau
cd integration-tau
```

After reviewing the Promptfoo simulator recipient, OpenAI target, grader, and local callbacks, opt into one graded persona:

```bash
export OPENAI_API_KEY=your_openai_key
npx promptfoo@latest eval --filter-first-n 1 --grader openai:gpt-6-luna --no-share
```

A conversation can make up to ten simulator turns and ten target invocations, plus a rubric-grader attempt for this case. Tool callbacks, retries, and underlying provider behavior can add work, so those logical counts are not hard HTTP or cost limits. The simulator receives the persona instructions and conversation history; OpenAI receives the target conversation and mock function schemas/results, and the selected judge receives the transcript and rubric. The full run can start 33 conversations and up to eight grading attempts.

The JavaScript callbacks generate fictional profiles, search results, and confirmation objects locally. A confirmation string or passing transcript rubric does not prove that a booking was persisted, that user consent was enforced, or that a real airline action occurred. Do not connect these callbacks to actual booking or payment systems without separate authorization and enforcement tests. Keep real passenger and payment data out of the personas. `--no-share` disables Cloud sharing; local transcripts, caches, simulator logs, and provider retention need separate review.
