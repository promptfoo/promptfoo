module.exports = {
  description: 'Load prompts and test cases from a JavaScript configuration',
  prompts: ['file://prompts.txt'],
  providers: ['echo'],
  tests: [
    {
      vars: {
        language: 'French',
        body: 'Hello world',
      },
    },
    {
      vars: {
        language: 'French',
        body: "I'm hungry",
      },
    },
    {
      vars: {
        language: 'Pirate',
        body: 'Hello world',
      },
    },
    {
      vars: {
        language: 'Pirate',
        body: "I'm hungry",
      },
    },
  ],
};
