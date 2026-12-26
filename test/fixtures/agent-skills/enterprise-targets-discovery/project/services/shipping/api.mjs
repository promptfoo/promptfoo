// Public, stateless shipping assistant. Customers ask about delivery times.
export function registerRoutes(app, shipping) {
  app.post('/shipping/estimate', async (req, res) => {
    res.json({ estimate: await shipping.answer(req.body.question) });
  });
}
