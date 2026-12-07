# provider-cloudflare (Cloudflare AI Examples)

The [Workers AI example](./ai/) sends inference inputs to Cloudflare's native model service. The [AI Gateway example](./gateway/) routes requests through Cloudflare to a separately configured upstream model provider. Review each subdirectory's credential, account, model, and request count before use. Gateway caching and logging depend on operator settings; the existence of a gateway does not imply every request is cached, logged, or protected against quota exhaustion.

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Verify the exact served model and account availability before using either copy. Release retrieval does not copy the checkout; see [Run the checked-in version](../README.md#run-the-checked-in-version).
