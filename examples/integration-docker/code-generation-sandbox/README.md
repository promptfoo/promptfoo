# integration-docker/code-generation-sandbox (Docker Code Generation Sandbox)

This example sends three programming tasks to Anthropic, then runs extracted model-generated Python inside Epicbox-managed Docker containers. The trusted local Python assertion has access to the Docker daemon. Treat model code as untrusted and review the daemon, image, networking, filesystem, and resource limits; container controls do not guarantee that host compromise is impossible.

```bash
npx promptfoo@latest init --example integration-docker/code-generation-sandbox
cd integration-docker/code-generation-sandbox
```

## Usage

Use a restricted, disposable Linux environment with a Docker daemon. On Windows, Epicbox requires WSL 2 with Docker Desktop integration. Install the reviewed Python dependencies in a virtual environment:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

The historical assertion currently selects `python:3.9-alpine`, an end-of-life Python runtime. Keep generated-code execution on hold until the image is replaced with a supported, reviewed image pinned to an immutable digest and the real-container controls are rerun. Do not give the runner production credentials or mount sensitive host paths.

`validate_and_run_code.py` applies CPU and memory limits, extracts a fenced function, and compares its stdout with an authored expected value. A passing sample does not prove general correctness or containment. Assertion reasons can include captured output; protect local results, logs, and exports. If `DOCKER_HOST` points at a different daemon, that daemon receives the container requests.

After an authorized image update, run the local integration tests with Docker available:

```bash
python -m unittest discover -p 'test_*.py' -v
```

See the [sandboxed code evaluation guide](https://www.promptfoo.dev/docs/guides/sandboxed-code-evals/) and the [example CI runner](../../../.github/EXAMPLES.md).
