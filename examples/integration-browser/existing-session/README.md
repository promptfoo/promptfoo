# integration-browser/existing-session (Browser Session Connection)

This example contrasts connecting to Chrome through a DevTools debugging port with launching a new browser. The bundled page is a synthetic local demo; it does not establish that OAuth, SSO, or authorization controls work in another application.

## Review the browser session controls

Copy the files for inspection:

```bash
npx promptfoo@latest init --example integration-browser/existing-session
cd integration-browser/existing-session
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../../README.md#run-the-checked-in-version).

`promptfooconfig.yaml` contains two browser targets, both pointed at the demo on port 8080. The `existing-session` target connects to debugging port 9222; the `new-browser` target launches a headless browser. With the single test row, an unfiltered evaluation attempts both.

A DevTools connection can control the entire attached browser profile, including its authenticated pages, cookies, and sessions. Use a dedicated disposable profile containing only fictional data, bind debugging and the demo server to literal loopback, and confirm neither port is reachable from another machine. Do not attach your ordinary logged-in profile or sign in to a real account for this demo. The current demo server's bind settings and the browser provider's redirect behavior must be checked before running it; this README does not certify either control.

The browser actions and extracted text may be retained in local evaluation results. Disable sharing for a reviewed run with `--no-share`; that flag does not erase local results or Chrome profile state.
