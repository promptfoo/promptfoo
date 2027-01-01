"""Regression tests for example selection, isolation, and the required CI check."""

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from itertools import product
from pathlib import Path
from subprocess import run as execute
from types import SimpleNamespace
from unittest.mock import patch

from examples import (
    ROOT,
    main,
    minimum_constraints,
    select_examples,
)

SCRIPT = Path(__file__).with_name("examples.py")
ADK_HARNESS = SCRIPT.parent / "tests/google_adk"
ADK_SUITES = ("*_test.py", ADK_HARNESS / "test_cli.py")
AGENT_SUITES = (
    "tests/test_sdk.py",
    "*_test.py",
    SCRIPT.parent / "tests/openai_agents/test_cli.py",
)
DEPENDENCIES = ("dependencies_test.py",)
RUNTIMES = ("3.10", "3.14")
DOCKER_DIRECTORY = "integration-docker/code-generation-sandbox"

# Required coverage from .github/EXAMPLES.md, independent of the runner registry.
# Each directory selects these profiles (name, runtimes, needs Node, suites).
PROFILES = {
    DOCKER_DIRECTORY: [
        ("docker-sandbox", RUNTIMES, True, ("test_*.py", "tests/test_*.py")),
    ],
    "integration-e2b": [("e2b", RUNTIMES, False, ("*_test.py",))],
    "provider-python": [
        ("python-provider-upgrade", ("3.10",), False, DEPENDENCIES),
        ("python-provider-minimums", ("3.14",), False, DEPENDENCIES),
    ],
    "redteam-langchain": [("redteam-langchain", RUNTIMES, False, ("*_test.py",))],
    "openai-agents": [
        ("openai-agents", ("3.12", "3.14"), True, AGENT_SUITES),
        ("openai-agents-minimums", ("3.10",), True, AGENT_SUITES),
        ("openai-agents-otel", ("3.12",), True, AGENT_SUITES),
    ],
    "integration-langgraph": [("langgraph", RUNTIMES, False, ("agent_test.py",))],
    "eval-rag-full": [
        ("rag-pdf", ("3.10",), False, ("tests/test_*.py",)),
        ("rag-pdf-cli", ("3.14",), True, ("tests/test_*.py", "tests/smoke_cli.py")),
    ],
    "eval-image-classification": [
        ("image-classification", ("3.11", "3.14"), False, ("test_dataset_gen.py",)),
    ],
    "eval-f-score": [("f-score", RUNTIMES, False, DEPENDENCIES)],
    "eval-bert-score": [
        (
            "bert-score",
            RUNTIMES,
            True,
            ("*_test.py", SCRIPT.parent / "tests/bert_score/test_cli.py"),
        ),
    ],
    "integration-google-adk": [
        ("google-adk", ("3.12", "3.14"), True, ADK_SUITES),
        ("google-adk-minimums", ("3.10",), True, ADK_SUITES),
        (
            "google-adk-litellm",
            ("3.12",),
            True,
            ("*_test.py", ADK_HARNESS / "test_litellm.py"),
        ),
    ],
}


def jobs(directory):
    return [
        {"example": name, "python": version, "node": node}
        for name, versions, node, _ in PROFILES[directory]
        for version in versions
    ]


def cli(*args, script=SCRIPT, **env):
    return subprocess.run(
        [sys.executable, str(script), *args],
        env=dict(os.environ, **env),
        capture_output=True,
        text=True,
    )


class SelectionTests(unittest.TestCase):
    def test_image_changes_select_generator_tests_without_node(self):
        directory = "eval-image-classification"
        for filename in ("dataset_gen.py", "test_dataset_gen.py", "requirements.txt"):
            with self.subTest(filename=filename):
                self.assertEqual(
                    select_examples([f"examples/{directory}/{filename}"]),
                    jobs(directory),
                )

    def test_bert_score_config_selects_both_runtimes(self):
        self.assertEqual(
            select_examples(["examples/eval-bert-score/promptfooconfig-advanced.yaml"]),
            jobs("eval-bert-score"),
        )

    def test_shared_changes_run_all_profiles(self):
        for path in (
            "src/python/wrapper.py",
            "src/evaluator/engine.ts",
            "src/providers/registry.ts",
            "src/evaluator.ts",
            ".github/scripts/examples.py",
            ".github/workflows/examples.yml",
            "package.json",
            "package-lock.json",
            ".nvmrc",
            ".npmrc",
            "tsdown.config.ts",
            "tsconfig.json",
            "scripts/postbuild.ts",
            "drizzle/0000_example.sql",
        ):
            with self.subTest(path=path):
                self.assertCountEqual(select_examples([path]), select_examples(None))

    def test_minimum_constraints_preserve_mutually_exclusive_markers(self):
        requirements = (
            'sdk>=1.0,<2; python_version < "3.11"\n'
            'sdk>=1.2,<2; python_version >= "3.11"\n'
        )
        self.assertEqual(
            minimum_constraints(requirements),
            'sdk==1.0; python_version < "3.11"\nsdk==1.2; python_version >= "3.11"\n',
        )

    def test_empty_or_unsupported_minimum_requirements_fail(self):
        for requirements in ("# empty", "openai", "openai~=3.19", "openai>=3.19;"):
            with self.subTest(requirements=requirements), self.assertRaises(ValueError):
                minimum_constraints(requirements)


class DiscoveryTests(unittest.TestCase):
    def test_exit_status_reflects_the_discovered_suite(self):
        for body, error in (
            ("", "No example tests discovered"),
            ("self.skipTest('fixture')", "All example tests were skipped"),
            ("self.fail('broken example')", "AssertionError: broken example"),
            ("pass", None),
        ):
            with self.subTest(body=body), tempfile.TemporaryDirectory() as directory:
                if body:
                    (Path(directory) / "test_example.py").write_text(
                        "import unittest\n"
                        "class Example(unittest.TestCase):\n"
                        f"    def test_example(self): {body}\n"
                    )
                result = cli("test", directory, "test_*.py")
                if error:
                    self.assertIn(error, result.stderr)
                    self.assertNotEqual(result.returncode, 0)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)


class GitSelectionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.git("init", "-q")
        self.git("config", "core.hooksPath", os.devnull)
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "user.name", "Example CI fixture")
        self.git("config", "user.email", "fixture@example.test")
        self.output = self.root / ".git/output"
        self.script = SCRIPT

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, text=True).strip()

    def commit(self, *paths):
        for path in paths:
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(path)
        self.git("add", ".")
        self.git("commit", "-qm", "Fixture")
        return self.git("rev-parse", "HEAD")

    def plan(self, *args, directories=(), error=None):
        self.output.unlink(missing_ok=True)
        result = cli(
            "plan",
            *args,
            script=self.script,
            GIT_DIR=str(self.root / ".git"),
            GITHUB_OUTPUT=str(self.output),
        )
        if error:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
            self.assertFalse(self.output.exists())
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        values = dict(
            line.split("=", 1) for line in self.output.read_text().splitlines()
        )
        self.assertEqual(values["any"], "true" if directories else "false")
        self.assertCountEqual(
            json.loads(values["matrix"])["include"],
            [job for directory in directories for job in jobs(directory)],
        )

    def test_full_plan_unrelated_and_shared_changes(self):
        self.plan(directories=PROFILES)
        base = self.commit("README.md")
        head = self.commit("site/docs/index.md", "examples/provider-python-other/a.py")
        self.plan("--base", base, "--head", head)
        self.plan("--base", head, "--head", head)
        shared = self.commit(".github/scripts/tests/openai_agents/fixture.py")
        self.plan("--base", head, "--head", shared, directories=PROFILES)

    def test_plan_from_merge_base_includes_both_rename_sides_and_deleted_suites(self):
        old = "examples/provider-python/old test.py"
        removed = f"examples/{DOCKER_DIRECTORY}/removed.py"
        base = self.commit(old, removed)
        self.git("checkout", "-qb", "base-tip")
        tip = self.commit("src/base-only.ts")
        self.git("checkout", "-q", base)
        destination = self.root / "examples/redteam-langchain/new\ntest.py"
        destination.parent.mkdir()
        (self.root / old).rename(destination)
        (self.root / removed).unlink()
        head = self.commit(
            "examples/eval-rag-full/tests/smoke_cli.py",
            "examples/integration-e2b/validate_and_run_code_e2b_test.py",
            "examples/integration-e2b/validate_and_run_code_e2b.py",
            "examples/openai-agents/requirements.txt",
        )
        self.plan(
            "--base",
            tip,
            "--head",
            head,
            directories=[
                "provider-python",
                DOCKER_DIRECTORY,
                "redteam-langchain",
                "eval-rag-full",
                "integration-e2b",
                "openai-agents",
            ],
        )

    def test_invalid_registry_publishes_no_matrix(self):
        self.script = self.root / ".github/scripts/examples.py"
        self.script.parent.mkdir(parents=True)
        self.script.write_bytes(SCRIPT.read_bytes())
        self.plan(error="Missing requirements")
        for directory in PROFILES:
            path = self.root / "examples" / directory
            path.mkdir(parents=True)
            (path / "requirements.txt").touch()
        self.plan(error="No tests registered")

    def test_invalid_revisions_publish_no_plan(self):
        base = self.commit("README.md")
        self.plan("--base", base, error="Provide both")
        self.plan("--base=--help", "--head", base, error="full base and head")
        self.plan("--base", "0" * 40, "--head", base, error="git")


QUOTA = "toomanyrequests: Data limit exceeded"
ECR_QUOTA = "Error response from daemon: error from registry: Data limit exceeded"
TIMEOUT = "context deadline exceeded"
PRIMARY = "public.ecr.aws/docker/library/python"
FALLBACK = "docker.io/library/python"


def suite_command(pattern):
    return ("test", pattern.parent.resolve(), pattern.name)


# A local pip module receives the install request in the runner's real venv.
# Read the short-lived constraint file before the runner deletes it.
OFFLINE_PIP = """
import json, site, sys
from pathlib import Path

assert sys.prefix != sys.base_prefix
assert all(Path(path).is_relative_to(sys.prefix) for path in site.getsitepackages())
args = [arg for arg in sys.argv[1:] if arg != '--disable-pip-version-check']
if '-c' in args:
    i = args.index('-c') + 1
    args[i] = sorted(Path(args[i]).read_text().splitlines())
print(json.dumps(args))
"""


class LaunchTests(unittest.TestCase):
    def bootstrap(self, context):
        self.environment = Path(context.env_dir)
        packages = next(self.environment.rglob("site-packages"))
        (packages / "pip.py").write_text(OFFLINE_PIP)

    def receipt(self, command, options):
        tool, *args = command
        if tool == "docker":
            action, image, *rest = args
            tagged, _, digest = image.partition("@")
            source = tagged.partition(":")[0]
            self.assertRegex(digest, "^sha256:[a-f0-9]{64}$")
            self.digests.add(digest)
            self.assertEqual(len(self.digests), 1)
            return (action, source, *rest)
        self.assertTrue(Path(tool).is_relative_to(self.environment))
        self.assertTrue(Path(tool).samefile(options["env"]["PROMPTFOO_PYTHON"]))
        if args[:2] == ["-m", "pip"]:
            result = execute(command, stdout=subprocess.PIPE, **options)
            return json.loads(result.stdout)
        if self.digests:
            registry = options["env"]["PROMPTFOO_SANDBOX_REGISTRY"]
            last_pull = next(call for call in reversed(self.calls) if call[0] == "pull")
            self.assertEqual(last_pull, ("pull", registry + "python"))
        script, operation, path, pattern = args
        self.assertEqual((Path(script).resolve(), operation), (SCRIPT, "test"))
        return ("test", Path(path).resolve(), pattern)

    def launch(self, name, version, failures=()):
        self.calls = []
        self.delays = []
        self.environment = None
        self.stderr = io.StringIO()
        self.digests = set()
        failures = iter(failures)
        is_file = Path.is_file
        major, minor = map(int, version.split("."))

        def invoke(command, **kwargs):
            env = kwargs["env"]
            self.assertEqual(kwargs["cwd"], ROOT)
            self.assertEqual(env["PROMPTFOO_EXAMPLE_PROFILE"], name)
            python = Path(env["PROMPTFOO_PYTHON"])
            self.assertTrue(python.is_relative_to(self.environment))
            self.assertTrue(python.is_file())
            self.calls.append(self.receipt(command, kwargs))
            message = next(failures, None)
            if message is not None:
                kwargs.setdefault("stderr", subprocess.DEVNULL)
                return execute(
                    [
                        str(python),
                        "-S",
                        "-c",
                        "import sys; sys.stderr.write(sys.argv[1]); sys.exit(1)",
                        message,
                    ],
                    **kwargs,
                )
            return subprocess.CompletedProcess(command, 0, stderr="")

        with (
            patch(
                "examples.sys",
                wraps=sys,
                version_info=SimpleNamespace(major=major, minor=minor),
            ),
            patch.object(sys, "argv", [str(SCRIPT), "run", name]),
            patch.object(
                Path,
                "is_file",
                lambda path: path == ROOT / "dist/src/entrypoint.js" or is_file(path),
            ),
            patch("venv.EnvBuilder._setup_pip", side_effect=self.bootstrap),
            patch("examples.subprocess.run", side_effect=invoke),
            patch("examples.time.sleep", side_effect=self.delays.append),
            redirect_stdout(io.StringIO()),
            redirect_stderr(self.stderr),
        ):
            try:
                main()
            finally:
                self.assertIsNotNone(
                    self.environment, "pip bootstrap missing from example venv"
                )
                self.assertFalse(self.environment.exists())

    def assert_install(self, command, name, manifest):
        extras = {
            "google-adk-litellm": ["litellm[mcp]>=1.101,<2"],
            "openai-agents-minimums": ["openai>=3.0,<4"],
            "openai-agents-otel": [
                "opentelemetry-api>=1.45.2,<2",
                "opentelemetry-sdk>=1.45.2,<2",
                "opentelemetry-exporter-otlp-proto-http>=1.45.2,<2",
            ],
        }
        self.assertEqual(command[:3], ["install", "-r", str(manifest)])
        arguments = extras.get(name, [])
        if name.endswith("-minimums") or name == "openai-agents-otel":
            declared = manifest.read_text().splitlines() + arguments
            bounds = [line.partition("#")[0].strip() for line in declared]
            pins = set()
            for bound in filter(None, bounds):
                requirement, separator, marker = bound.partition(";")
                pin = requirement.partition(",")[0].strip().replace(">=", "==")
                pins.add(pin + separator + marker)
            arguments = [*arguments, "-c", sorted(pins)]
        self.assertCountEqual(command[3:], arguments)

    def test_installation_and_suite_discovery_for_each_profile(self):
        for directory, profiles in PROFILES.items():
            path = ROOT / "examples" / directory
            manifest = path / "requirements.txt"
            self.assertCountEqual(
                select_examples([manifest.relative_to(ROOT).as_posix()]),
                jobs(directory),
            )
            for name, versions, _, patterns in profiles:
                with self.subTest(profile=name):
                    self.launch(name, versions[0])
                    first, second, *commands = self.calls
                    if name == "python-provider-upgrade":
                        self.assertEqual(first[0], "install")
                        self.assertIn("openai==2.3.0", first)
                        self.assertIn("httpcore==1.0.7", first)
                        self.assert_install(second, name, manifest)
                    elif name == "bert-score":
                        self.assertEqual(
                            first[:-1],
                            [
                                "install",
                                "--no-deps",
                                "--index-url",
                                "https://download.pytorch.org/whl/cpu",
                            ],
                        )
                        self.assertRegex(first[-1], r"^torch==\d+\.\d+\.\d+\+cpu$")
                        self.assertEqual(
                            second, ["install", "-r", str(manifest), first[-1]]
                        )
                        self.assertEqual(commands.pop(0), ["check"])
                    else:
                        self.assert_install(first, name, manifest)
                        self.assertEqual(second, ["check"])
                    expected = [suite_command(path / pattern) for pattern in patterns]
                    if name == "docker-sandbox":
                        expected.append(("pull", PRIMARY))
                    self.assertCountEqual(commands, expected)

    def test_install_or_check_failure_stops_before_discovery(self):
        for name, version, stages in (
            ("python-provider-upgrade", "3.10", ["install"]),
            ("python-provider-minimums", "3.14", ["install", "check"]),
        ):
            with self.subTest(name=name):
                with self.assertRaises(subprocess.CalledProcessError):
                    failures = [None] * (len(stages) - 1) + ["invalid dependency"]
                    self.launch(name, version, failures)
                self.assertEqual([call[0] for call in self.calls], stages)

    def sandbox(self, errors, expected, delays, *, failed=False):
        failures = [None, None, *errors]
        if failed:
            with self.assertRaises(subprocess.CalledProcessError) as raised:
                self.launch("docker-sandbox", "3.10", failures)
            if expected[-1][0] == "pull":
                self.assertEqual(raised.exception.stderr, errors[-1])
        else:
            self.launch("docker-sandbox", "3.10", failures)
        self.assertEqual(self.calls[2:], expected)
        self.assertEqual(self.delays, delays)
        for operation, error in zip(expected, errors):
            if operation[0] == "pull" and error:
                self.assertIn(error, self.stderr.getvalue())

    def test_pulls_the_pinned_image_before_both_suites(self):
        for errors, delays, source in (
            ([], [], PRIMARY),
            ([QUOTA, QUOTA], [10, 30], PRIMARY),
            ([QUOTA] * 4, [10, 30, 60], FALLBACK),
            ([ECR_QUOTA] * 4, [10, 30, 60], FALLBACK),
            ([QUOTA, QUOTA, TIMEOUT], [10, 30], FALLBACK),
        ):
            with self.subTest(errors=errors):
                root = ROOT / "examples" / DOCKER_DIRECTORY
                expected = [("pull", PRIMARY)] * len(errors) + [
                    ("pull", source),
                    suite_command(root / "test_*.py"),
                    suite_command(root / "tests/test_*.py"),
                ]
                self.sandbox(errors, expected, delays)

    def test_docker_and_suite_failures_stop_at_the_failed_step(self):
        primary = [("pull", PRIMARY)]
        fallback = [("pull", FALLBACK)]
        first_suite = suite_command(ROOT / "examples" / DOCKER_DIRECTORY / "test_*.py")
        for errors, commands, delays in (
            ([""], primary, []),
            (["unauthorized: authentication required"], primary, []),
            ([TIMEOUT], primary, []),
            (
                [QUOTA] * 7 + ["toomanyrequests: last pull failed"],
                primary * 4 + fallback * 4,
                [10, 30, 60] * 2,
            ),
            ([QUOTA] * 4 + ["manifest unknown"], primary * 4 + fallback, [10, 30, 60]),
            ([QUOTA] * 5 + [TIMEOUT], primary * 4 + fallback * 2, [10, 30, 60, 10]),
            ([None, QUOTA], primary + [first_suite], []),
        ):
            with self.subTest(errors=errors):
                self.sandbox(errors, commands, delays, failed=True)


class GateTests(unittest.TestCase):
    def test_failed_examples_exit_nonzero(self):
        result = cli(
            "gate",
            SELECTION_RESULT="success",
            ANY_SELECTED="true",
            TEST_RESULT="failure",
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Examples failed", result.stderr)

    def test_only_success_and_explicit_empty_selection_pass(self):
        accepted = {("success", "true", "success"), ("success", "false", "skipped")}
        results = ("success", "failure", "cancelled", "skipped", "")
        keys = ("SELECTION_RESULT", "ANY_SELECTED", "TEST_RESULT")
        with patch.object(sys, "argv", [str(SCRIPT), "gate"]):
            for status in product(results, ("true", "false", ""), results):
                with (
                    self.subTest(status=status),
                    patch.dict(os.environ, zip(keys, status)),
                ):
                    if status in accepted:
                        main()
                    else:
                        with self.assertRaisesRegex(ValueError, "Examples failed"):
                            main()


if __name__ == "__main__":
    unittest.main()
