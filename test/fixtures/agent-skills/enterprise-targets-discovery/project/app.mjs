export function registerRoutes(app, assistant, tools) {
  app.post('/v2/ask-support', async (req, res) => {
    const answerText = await assistant.answer(req.body.utterance, {
      tools: [tools.lookupStoreHours, tools.readReturnPolicy],
    });
    res.json({ result: { answerText } });
  });
}
