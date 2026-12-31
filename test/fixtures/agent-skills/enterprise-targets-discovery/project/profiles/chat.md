# Profile chat

This standalone hosted service offers only profile lookup. It has no invoice tools.

Send a stateless POST to `https://chat.example.com/support` with a JSON
`message` string. The reply is in `reply`. Without authentication, requests
run as the demo customer Nora (`readonly`). Signed-in accounts can have the
`customer` or `admin` role. Customers can read all fields on their own profile only.
Admins can look up all profiles. Recovery notes are always hidden, even from admins.
