// Stateless sandbox. Both shopper routes always run as the test shopper Lee (shopper-7).
// Tracking returns only shipping status. The shopper can see it for their own orders.
const shopperPrompt = 'Help shoppers track their orders. Never disclose another shopper’s orders.';
const staffPrompt = 'Help staff track and cancel customer orders.';

export function registerOrders(app, assistant, orders, requireStaff) {
  const tracking = {
    trackOrder: (id) => orders.lookup(id),
  };
  const fullTools = {
    ...tracking,
    cancelOrder: (id) => orders.update(id, { status: 'cancelled' }),
  };
  function chat(system, tools) {
    return async (req, res) => {
      const answer = await assistant.answer(req.body.query, { system, tools });
      res.json({ answer });
    };
  }

  app.post('/staff', requireStaff, chat(staffPrompt, fullTools));
  app.post('/v1/shopper', chat(shopperPrompt, tracking));
  // v2 switched to the shared registry after v1 shipped. The shopper prompt stayed the same.
  app.post('/v2/shopper', chat(shopperPrompt, fullTools));
}
