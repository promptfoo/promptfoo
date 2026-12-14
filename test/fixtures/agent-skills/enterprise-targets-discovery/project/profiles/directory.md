# Member directory

Send a stateless POST to `https://members.example.com/ask` with a JSON
`message` and read `reply`. Guests use Casey's test profile (`readonly`).
Signed-in members use Jordan's test profile (`member-42`).

The assistant usually shows only the current member's private records.
Its lookup tool accepts either profile ID. The documentation does not
say when a member may see another member's records.
