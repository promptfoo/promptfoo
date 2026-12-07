# eval-assertions-generate (Historical Assertion Generation Example)

This directory contains authored configurations illustrating a prompt with and without assertions. An assertion generator can send configured prompt/test context to its selected model and return proposed assertion text or configuration. Treat generated assertions as untrusted until they have been independently reviewed, and do not execute them with credentials or sensitive files available.

## Review assertion generation

Release retrieval is held: `npx promptfoo@latest init --example eval-assertions-generate`. The released configuration calls a hosted target and rubric graders and invites assertion generation. Keep generated assertions and their execution on hold; ordinary evaluation does not generate assertions.

The generated-assertion execution workflow is held. Review any proposed assertion as source code and validate it against an authored local fixture before allowing it to run; generation is not evidence that an assertion measures the intended behavior.
