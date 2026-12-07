# integration-browser/headless (Headless Browser Automation)

Use Playwright to drive a scripted Gradio chatbot and calculator on loopback. The chatbot config has three browser rows; the calculator config checks two results, `15` and `80`. These checks exercise page interaction and extracted text, not an AI model or hosted judge.

`npx promptfoo@latest init --example integration-browser/headless` retrieves the released example, not this checkout's loopback repair. Do not run the 0.126.0 server as this fixture: it binds to all interfaces. Use the source checkout instead.

## Prerequisites

Use Python 3.10 or later, Node.js, and the repository's reviewed Node dependencies. From the repository root:

```bash
npx --no-install playwright install chromium
python -m venv examples/integration-browser/headless/.venv
examples/integration-browser/headless/.venv/bin/python -m pip install -r examples/integration-browser/headless/requirements.txt
```

In Windows PowerShell, create the environment with `py -3 -m venv examples/integration-browser/headless/.venv` and use `examples\integration-browser\headless\.venv\Scripts\python.exe` for installation and startup. Use `npx.cmd` if execution policy prevents the wrapper from starting. Python Playwright is not required.

## Running the Example

Disable Gradio analytics before starting the server:

```bash
GRADIO_ANALYTICS_ENABLED=False examples/integration-browser/headless/.venv/bin/python examples/integration-browser/headless/gradio_demo.py
```

In PowerShell, set `$env:GRADIO_ANALYTICS_ENABLED='False'` before starting the script. Gradio versions can also perform package-version checks or other startup requests; review the installed version's behavior if outbound traffic matters. Installing packages and Chromium contacts their distribution services.

The revised server binds to `127.0.0.1:7860` without creating a share link. In another terminal at the repository root, run either configuration:

```bash
npm run local -- eval -c examples/integration-browser/headless/promptfooconfig.yaml --no-cache --no-share --no-write
npm run local -- eval -c examples/integration-browser/headless/calculator-example.yaml --no-cache --no-share --no-write
```

The chatbot steps type into `textarea[data-testid="textbox"]`, click `button#submit-button`, and extract the last response. The calculator reads the result textbox rather than its static label, so an empty result fails. The configs use fixed waits for this fixture; adjust selectors and wait conditions when adapting them to another page. Avoid verbose logs when page content is private.

## Additional Resources

- [Browser provider documentation](https://www.promptfoo.dev/docs/providers/browser/)
- [Playwright selectors](https://playwright.dev/docs/selectors)
- [Gradio documentation](https://www.gradio.app/docs)
