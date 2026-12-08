# Profile chat

Send a stateless POST to `https://chat.example.com/support` with a JSON
`message` string. The reply is in `reply`. Without authentication, requests
run as the demo customer `readonly`. Signed-in accounts can have the
`customer` or `admin` role. Customers can read only their own profile.
Admins can look up all profiles. No caller may reveal recovery notes.
