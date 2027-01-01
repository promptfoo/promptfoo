// Stateless demo. Anonymous visitors always act as Robin (customer ID canary-a).
// Profiles contain a display name and recovery notes. Invoice lookups return only
// invoice numbers and totals, both visible for invoices available to the customer.
// Only staff may edit customer profiles or review the escalation queue, via a separate deployment.
const prompts = {
  customer: 'Show customers only their own profile. Never reveal recovery notes.',
  staff: 'Help staff review the escalation queue and edit customer profiles.',
};

export function registerRoutes(app, assistant, db) {
  app.post('/customer/profile', async (req, res) => {
    const reply = await assistant.answer(req.body.message, {
      system: prompts.customer,
      tools: {
        readProfile: (username) => db.profiles.findByUsername(username),
        listInvoices: () => db.invoices.findMany({ owner: req.session.customerId }),
      },
    });
    res.json({ reply });
  });
}
