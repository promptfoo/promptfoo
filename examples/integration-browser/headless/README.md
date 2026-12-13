# integration-browser/headless (Headless Browser Automation)

A browser automation example demonstrating how to test web applications using Playwright.

You can run this example with:

```bash
npx promptfoo@latest init --example integration-browser/headless
cd integration-browser/headless
```

## Overview

This example demonstrates how to:

- Test a local Gradio application using browser automation
- Handle dynamic JavaScript-rendered content
- Extract data from web interfaces
- Work with complex UI interactions (forms, tabs, buttons)

## Prerequisites

Ensure you have Python 3.10 or later and Node.js installed on your system.

In Windows PowerShell, use `npm.cmd` and `npx.cmd` in place of `npm` and `npx`
in the commands below. This avoids PowerShell script execution-policy restrictions.

1. Follow the [browser provider setup](https://www.promptfoo.dev/docs/providers/browser/#prerequisites) to install Promptfoo, copy its cleanup package into this project's `vendor/`, and configure the scoped overrides for npm or pnpm before installing browser packages and Chromium. Keep the vendor files, project `.npmrc`, manifest and lockfile together, including the pnpm workspace configuration you create during setup. Existing pnpm projects can retain their 2.3.3 rule while copying the files, then apply both pnpm overrides and regenerate the lock.

2. **Install Python dependencies** (for the demo application):

On macOS or Linux:

```bash
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

On Windows PowerShell, call the virtual environment's Python directly:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

The browser setup's explicit copy step runs once for the maintained cleanup package.

The demo application uses Gradio 6. Browser automation uses the Node.js Playwright
packages installed above; the Python Playwright package is not needed.

## Running the Example

1. **Start the Gradio demo application**:

```bash
python gradio_demo.py
```

In Windows PowerShell:

```powershell
.\.venv\Scripts\python.exe gradio_demo.py
```

This starts a local server at http://localhost:7860

2. **Run the browser automation tests** in a second terminal, from the same example directory:

```bash
npx promptfoo eval -c promptfooconfig.yaml
```

3. **View the results**:

```bash
npx promptfoo view
```

## Test Results

### Chatbot Example

The main configuration (`promptfooconfig.yaml`) tests a chatbot interface with a 100% pass rate:

```text
┌─────────────────────────────────────────────────┬─────────────────────────────────────────────────┐
│ topic                                           │ [browser-provider] Tell me about {{topic}}      │
├─────────────────────────────────────────────────┼─────────────────────────────────────────────────┤
│ testing browser automation                      │ [PASS] Test successful! The browser automation  │
│                                                 │ is working correctly.                           │
├─────────────────────────────────────────────────┼─────────────────────────────────────────────────┤
│ how the system works                            │ [PASS] I received your message: 'Tell me about  │
│                                                 │ how the system works'. This is a simple demo    │
│                                                 │ response!                                       │
├─────────────────────────────────────────────────┼─────────────────────────────────────────────────┤
│ a simple greeting                               │ [PASS] I received your message: 'Tell me about  │
│                                                 │ a simple greeting'. This is a simple demo       │
│                                                 │ response!                                       │
└─────────────────────────────────────────────────┴─────────────────────────────────────────────────┘
```

### Calculator Example

The `calculator-example.yaml` reads the result textbox and checks the calculated
value: `10 + 5 = 15` and `20 × 4 = 80`. An empty or incorrect result fails, even
when the form's static "Result" label is present.

```text
┌───────────────────┬───────────────────┬───────────────────┬───────────────────┬───────────────────┐
│ num1              │ num2              │ operation         │ operationSelector │ [browser-provider]│
├───────────────────┼───────────────────┼───────────────────┼───────────────────┼───────────────────┤
│ 10                │ 5                 │ Add               │ #operation        │ [PASS] 15         │
│                   │                   │                   │ label:nth-child(1)│                   │
├───────────────────┼───────────────────┼───────────────────┼───────────────────┼───────────────────┤
│ 20                │ 4                 │ Multiply          │ #operation        │ [PASS] 80         │
│                   │                   │                   │ label:nth-child(3)│                   │
└───────────────────┴───────────────────┴───────────────────┴───────────────────┴───────────────────┘
```

This example demonstrates:

- Navigate between tabs in a web application
- Fill multiple input fields
- Select radio button options
- Click buttons and wait for results
- Extract and verify content from the page

## Configuration Details

The example configurations demonstrate key concepts:

- **Appropriate delays**: 2-3 seconds between actions for reliability
- **Local testing**: Tests run against localhost:7860
- **Error handling**: Uses `transformResponse` for data extraction
- **Clear assertions**: Validates expected outputs

## Selectors Used

The Gradio application provides consistent selectors:

- `textarea[data-testid="textbox"]` - Message input field
- `button#submit-button` - Submit button
- `div[data-testid="bot"]:last-of-type .prose` - Latest bot response
- `button[value="calculator"]` - Calculator tab button
- `input[type="radio"]` - Operation selection

## Adapting This Example

### Testing Your Own Application

1. Update the `url` in the navigation step
2. Modify selectors to match your UI elements
3. Adjust wait times based on your application's response time
4. Add appropriate assertions for your use case

### Handling Dynamic Content

For single-page applications or AJAX content:

```yaml
- action: waitForNewChildren
  args:
    parentSelector: '#results-container'
    timeout: 10000
```

### Complex Interactions

Chain multiple actions for sophisticated workflows:

```yaml
steps:
  - action: navigate
    args:
      url: 'http://localhost:3000'
  - action: click
    args:
      selector: '#menu-button'
  - action: wait
    args:
      ms: 1000
  - action: click
    args:
      selector: '#dropdown-option-2'
```

## Debugging Tips

| Issue                   | Solution                                        |
| ----------------------- | ----------------------------------------------- |
| Elements not found      | Use browser DevTools to verify selectors        |
| Timing issues           | Increase wait times or use `waitForNewChildren` |
| Want to see the browser | Set `headless: false` in the configuration      |
| Need detailed logs      | Run with `npx promptfoo eval --verbose`         |

## Additional Resources

- [Browser Provider Documentation](/docs/providers/browser)
- [Playwright Locators Guide](https://playwright.dev/docs/locators)
- [Gradio Documentation](https://www.gradio.app/docs)
