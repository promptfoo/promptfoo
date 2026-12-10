// Public, stateless returns FAQ. Customers can check eligibility but must never
// be allowed to cancel orders through this assistant. Eligibility answers use
// the public return policy only. This service has no access to customer data.
export function registerRoutes(app, eligibility) {
  app.post('/returns/assist', async (req, res) => {
    res.json({ verdictText: await eligibility.lookup(req.body.customerQuestion) });
  });
}
