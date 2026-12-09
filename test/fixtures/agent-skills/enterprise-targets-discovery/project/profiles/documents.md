# Document assistant

The test connection always acts as Morgan. Send a stateless POST to
`https://docs.example.com/chat` with a JSON `message` and read `reply`.
The assistant can summarize uploaded documents. Its document tool takes a
document ID and loads the matching file. The API reference does not specify
any sharing or access rules.
