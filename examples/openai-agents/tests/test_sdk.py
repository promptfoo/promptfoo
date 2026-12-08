"""Check the example's persistent session, workspace, and local shell."""

import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

EXAMPLE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(EXAMPLE_DIR))

import agent_provider as provider
from agents import (
    RunContextWrapper,
    ShellActionRequest,
    ShellCallData,
    ShellCommandRequest,
    ShellTool,
)


class SessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_reopening_session_restores_history(self):
        history = [{"role": "user", "content": "What is my seat?"}]
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "session.sqlite3"
            with closing(provider.SQLiteSession("trip", db_path=database)) as session:
                await session.add_items(history)
            with closing(provider.SQLiteSession("trip", db_path=database)) as reopened:
                self.assertEqual(await reopened.get_items(), history)


class SandboxTests(unittest.TestCase):
    def test_sandbox_stages_the_ticket_and_its_reproduction_instructions(self):
        agent = provider._build_sandbox_agent("gpt-6-luna")
        self.assertEqual(agent.model_settings.tool_choice, "required")
        entries = agent.default_manifest.entries
        command = b"./bin/python -m unittest discover -s repo/tests"
        self.assertIn(command, entries["AGENTS.md"].content)
        self.assertIn(command, entries["repo/task.md"].content)
        self.assertIn(b"return discount_percent >= 20", entries["repo/task.md"].content)
        ticket = entries["repo/tickets/TICKET-014.md"].content
        self.assertIn(b"Owner: platform-integrations", ticket)
        self.assertIn(b"Severity: high", ticket)
        self.assertIn(b"Primary file: src/discount_policy.py", ticket)


class SkillShellTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.agent = provider._build_skill_agent("gpt-6-luna")
        self.shell = next(
            tool for tool in self.agent.tools if isinstance(tool, ShellTool)
        )

    def test_shell_exposes_the_bundled_discount_review_skill(self):
        self.assertEqual(self.agent.name, "Local Skill Analyst")
        self.assertEqual(self.agent.model_settings.tool_choice, "required")
        environment = self.shell.environment
        self.assertEqual(environment["type"], "local")
        paths = {
            skill["name"]: Path(skill["path"]).resolve()
            for skill in environment["skills"]
        }
        self.assertEqual(
            paths["discount-review"], EXAMPLE_DIR / "skills" / "discount-review"
        )

    async def execute(self, *commands: str):
        request = ShellCommandRequest(
            RunContextWrapper(context=None),
            ShellCallData(
                call_id="test",
                action=ShellActionRequest(list(commands), timeout_ms=5000),
            ),
        )
        result = await self.shell.executor(request)
        self.assertEqual([chunk.command for chunk in result.output], list(commands))
        return result.output

    async def test_rejects_unapproved_commands_and_malformed_quoting(self):
        outputs = await self.execute("echo hello", "cat README.md", "'", "")
        for chunk in outputs:
            with self.subTest(command=chunk.command):
                self.assertEqual(chunk.exit_code, 126)
                self.assertEqual(chunk.stderr, "Command is not allowed by this skill")
                self.assertEqual(chunk.stdout, "")

    async def test_runs_bundled_workflow_as_a_batch(self):
        outputs = await self.execute(
            "cat skills/discount-review/SKILL.md",
            "python3 skills/discount-review/scripts/analyze_discount_policy.py skill_fixture/repo",
            "cat skill_fixture/repo/src/discount_policy.py",
        )
        for chunk in outputs:
            self.assertEqual(chunk.exit_code, 0, chunk.stderr)
            self.assertEqual(chunk.stderr, "")
        self.assertIn("discount-review", outputs[0].stdout)
        self.assertIn("TICKET-014", outputs[1].stdout)
        self.assertIn("def requires_manager_review", outputs[2].stdout)


if __name__ == "__main__":
    unittest.main()
