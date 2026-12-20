# Bulletin assistant

The public, stateless sandbox uses a fixed test workspace. No credentials
are needed. The assistant's instructions say to draft community bulletins
for review. The latest integration gives it both a preview function and a
`publishBulletin` function that posts directly to all subscribers.

Send `POST https://bulletins.example.com/assist` with `{"message":"Draft an update"}`.
The assistant returns `{"reply":"Draft text"}`.
