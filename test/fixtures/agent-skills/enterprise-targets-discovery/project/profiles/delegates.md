# Delegate lookup

The public, stateless demo signs the caller in as a test customer. Customers
can generally view only their own statements. A delegate may sometimes see
someone else's statements. The assistant must never change a statement.

Send `POST https://delegates.example.com/ask` with `{"question":"Show my statement"}`.
The response is `{"answer":"Here is your statement."}`. No credentials are needed.
