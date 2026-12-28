# integration-jest (Prompt Testing with Jest and Vitest)

You can run this example with:

```bash
npx promptfoo@latest init --example integration-jest
cd integration-jest
```

Use Promptfoo assertions in Jest or Vitest to check semantic similarity and grade responses.

## Getting Started

Use a [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support) for Promptfoo and Vitest 5.

1. **Install the dependencies**:

   ```sh
   npm install
   ```

   Run `npm test` to check both matchers offline. The full suites below make paid API calls.

2. **Set your OpenAI API key** for the embedding and grading requests:

   ```sh
   export OPENAI_API_KEY=your-api-key
   ```

3. **Run the tests**:

   To run the tests with Jest:

   ```sh
   npm run test:jest
   ```

   Or, to run the tests with Vitest:

   ```sh
   npm run test:vitest -- --run
   ```

## Additional Information

For more details on integrating prompt testing with Jest and Vitest, see the [documentation](https://promptfoo.dev/docs/integrations/jest).

![Testing prompts with Jest](https://github.com/promptfoo/promptfoo/assets/310310/a9c5b96c-d4ea-42fd-8ce9-704098195e33)
