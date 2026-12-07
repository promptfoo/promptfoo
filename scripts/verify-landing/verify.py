"""Replay the published PR diffs in a temporary clone.

The stack order follows the membership of four GitHub stacks. After landing
sibling PRs on a member branch, it updates its descendants from their current
parents. It squashes the group's PRs bottom to top into their common base.

The child-first order runs twice. In its second pass, the script merges
the latest target into a PR branch whenever the target has changes outside
the PR's history, then squashes that updated branch. The parent-first
order cherry-picks each original diff onto the evolving main branch.

Save this file next to stack-order.json, child-first.json, parent-first.json
and metrics.json. Run
python3 verify.py. Requires recent Git, Python 3.8 or later, access
to GitHub and disk space for one clone. The script makes local commits in
the temporary clone and removes it after verification.
"""

import json
from pathlib import Path
import re
import subprocess
import tempfile


REMOTE = "https://github.com/promptfoo/promptfoo.git"
FOLDER = Path(__file__).resolve().parent


def git(repo, *arguments):
    command = ["git", "-C", str(repo), *arguments]
    result = subprocess.run(command, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(f"{command} failed\n{result.stdout}\n{result.stderr}")
    return result.stdout.strip()


def check(actual, expected, label):
    if actual != expected:
        raise ValueError(f"{label} expected {expected}, got {actual}")


def tree(repo, ref):
    return git(repo, "rev-parse", f"{ref}^{{tree}}")


TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|__snapshots__|fixtures|__mocks__)/"
    r"|[._](test|spec)\.|\.browser\.[jt]sx?$|/test_[^/]+\.py|test(fixtures|utils)\.",
    re.I,
)


class LineCounter:
    """Count the lines of changed text files and check Git's diff statistics."""

    def __init__(self, repo):
        self.command = ["git", "-C", str(repo)]
        self.lengths = {}

    def records(self, *arguments):
        stream = subprocess.check_output(self.command + list(arguments))
        return filter(None, stream.split(b"\0"))

    def counts(self, revision, paths):
        blobs = {}
        for record in self.records("ls-tree", "-rz", revision):
            metadata, path = record.split(b"\t", 1)
            if path in paths:
                blobs[path] = metadata.rsplit(b" ", 1)[1]
        unseen = sorted(set(blobs.values()) - self.lengths.keys())
        if unseen:
            command = self.command + ["cat-file", "--batch"]
            with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
                for oid in unseen:
                    proc.stdin.write(oid + b"\n")
                    proc.stdin.flush()
                    key, kind, size = proc.stdout.readline().split()
                    assert key == oid and kind == b"blob"
                    content = proc.stdout.read(int(size))
                    assert proc.stdout.read(1) == b"\n"
                    unterminated = bool(content) and not content.endswith(b"\n")
                    self.lengths[oid] = content.count(b"\n") + int(unterminated)
        return {path: self.lengths[oid] for path, oid in blobs.items()}

    def diff(self, before, after):
        edits = {}
        for record in self.records("diff", "--no-renames", "--numstat", "-z", before, after):
            added, removed, path = record.split(b"\t", 2)
            if b"-" not in (added, removed):
                edits[path] = int(added), int(removed)
        prior = self.counts(before, edits)
        revised = self.counts(after, edits)
        tests = {path for path in edits if TEST_PATH.search(path.decode(errors="replace"))}
        result = {}
        for scope, files in [("tests", tests), ("other", edits.keys() - tests), ("all", edits)]:
            old = sum(prior.get(path, 0) for path in files)
            new = sum(revised.get(path, 0) for path in files)
            net = new - old
            added = sum(edits[path][0] for path in files)
            removed = sum(edits[path][1] for path in files)
            assert net == added - removed
            result[scope] = dict(
                files=len(files), before=old, after=new, net=net, added=added, removed=removed
            )
        return result


def verify_metrics(repo, plan):
    """Recount all table rows from the six recorded Git revisions."""
    report = json.loads((FOLDER / "metrics.json").read_text())
    revisions = report["revisions"]
    keys = {
        "previousMain": "priorBase",
        "previousCombined": "earlierCommit",
        "main": "base",
        "control": "controlCommit",
        "cohort": "cohortCommit",
        "combined": "ciCommit",
    }
    check(revisions, {name: plan[key] for name, key in keys.items()}, "Line count inputs")
    for name, commit in revisions.items():
        check(tree(repo, commit), report["trees"][name], f"{name} tree")
    counter = LineCounter(repo)
    for name, pair in report["comparisons"].items():
        counts = counter.diff(revisions[pair["before"]], revisions[pair["after"]])
        check(counts, pair["counts"], f"{name} line counts")
        print(f"Line counts for {name}  " + json.dumps(counts, sort_keys=True))
    changes = report["pullRequests"]
    by_number = {str(row["pr"]): row for row in plan["steps"]}
    check(sorted(changes), sorted(plan["heads"]), "Line count PRs")
    original_count = 0
    smaller = 0
    for number, entry in changes.items():
        current = entry["current"]
        check(current["head"], plan["heads"][number], f"#{number} head")
        check(current["base"], by_number[number]["diffBase"], f"#{number} base")
        for name in ("current", "original"):
            if name in entry:
                pins = entry[name]
                delta = counter.diff(pins["base"], pins["head"])
                check(delta, pins["counts"], f"#{number} {name} counts")
        if "original" in entry:
            old = entry["original"]
            original_count += 1
            delta = current["counts"]["all"]["net"] - old["counts"]["all"]["net"]
            check(delta, entry["netChange"], f"#{number} change in net lines")
            smaller += int(delta < 0)
            check(git(repo, "merge-base", old["head"], current["head"]), old["head"],
                  f"#{number} original tip preserved")
    check(original_count, plan["cohortSize"], "Original PR count")
    print(f"{smaller} of {original_count} original PRs have a smaller net line diff.")



def read_plan(name):
    data = json.loads((FOLDER / name).read_text())
    numbers = [row["pr"] for row in data["steps"]]
    check(numbers, data["order"], f"{name} order")
    check(len(numbers), len(data["heads"]), f"{name} length")
    check(sorted(numbers), sorted(map(int, data["heads"])), f"{name} PRs")
    prep = data["preparation"]
    check(numbers[: len(prep)], list(map(int, prep)), f"{name} preparation")
    for row in data["steps"]:
        check(row["sourceTip"], data["heads"][str(row["pr"])], f"#{row['pr']} tip")
        expected = data["base"] if row["target"] == "main" else data["heads"][str(row["target"])]
        check(row["targetTip"], expected, f"#{row['pr']} target")
    return data


def fetch_inputs(repo, plan):
    keys = ("base", "ciCommit", "cohortCommit", "priorBase", "earlierCommit", "controlCommit")
    commits = {plan[key] for key in keys} | set(plan["heads"].values())
    for commit in sorted(commits):
        if not re.fullmatch("[0-9a-f]{40}", commit):
            raise ValueError(f"Invalid commit ID {commit}")
        try:
            git(repo, "cat-file", "-e", f"{commit}^{{commit}}")
        except RuntimeError:
            # A reviewed branch may have moved or been deleted.
            git(repo, "fetch", "--quiet", "--no-tags", "origin", commit)
    check(tree(repo, plan["ciCommit"]), plan["tree"], "Combined CI")
    check(tree(repo, plan["cohortCommit"]), plan["cohortTree"], "Original cohort")
    for row in plan["steps"]:
        base = git(repo, "merge-base", row["sourceTip"], row["targetTip"])
        check(base, row["diffBase"], f"#{row['pr']} diff base")


def child_first(repo, plan, *, update_branches=False):
    label = "Update then squash" if update_branches else "Child first"
    updates = []
    tips = {int(n): sha for n, sha in plan["heads"].items()}
    tips["main"] = plan["base"]
    for row in plan["steps"]:
        pr = row["pr"]
        target = row["target"]
        source = tips.pop(pr)
        check(tree(repo, source), row["headTree"], f"#{pr} source")
        check(tree(repo, tips[target]), row["targetTreeBefore"], f"#{pr} target before")
        if update_branches and git(repo, "merge-base", tips[target], source) != tips[target]:
            git(repo, "switch", "--detach", source)
            git(repo, "merge", "--no-edit", "-m", f"Update #{pr} from {target}", tips[target])
            source = git(repo, "rev-parse", "HEAD")
            updates.append(pr)
        git(repo, "switch", "--detach", tips[target])
        git(repo, "merge", "--squash", source)
        git(repo, "commit", "--allow-empty", "-m", f"Squash #{pr} into {target}")
        tips[target] = git(repo, "rev-parse", "HEAD")
        actual = tree(repo, "HEAD")
        check(actual, row["targetTreeAfter"], f"#{pr} target after")
        print(f"{label}  #{pr} -> {target}  {actual}")
    check(tree(repo, tips["main"]), plan["tree"], label)
    return updates


def parent_first(repo, plan):
    git(repo, "switch", "--detach", plan["base"])
    landed = {"main"}
    for row in plan["steps"]:
        pr = row["pr"]
        if row["target"] not in landed:
            raise ValueError(f"#{pr} must follow #{row['target']}")
        # Store the original reviewed diff as one commit and apply it to updated main.
        original = git(
            repo, "commit-tree", tree(repo, row["sourceTip"]),
            "-p", row["diffBase"], "-m", f"Restack #{pr}"
        )
        git(repo, "cherry-pick", original)
        actual = tree(repo, "HEAD")
        check(actual, row["mainTreeAfter"], f"#{pr} on main")
        print(f"Parent first #{pr} -> main   {actual}")
        landed.add(pr)
        if len(landed) - 1 == plan["cohortSize"]:
            check(actual, plan["cohortTree"], "Result for the original PRs")
    check(tree(repo, "HEAD"), plan["tree"], "Parent-first result")


def stack_order(repo, plan):
    """Update each group's branches and squash their diffs into its shared base."""
    tips = {int(n): sha for n, sha in plan["heads"].items()}
    tips["main"] = plan["base"]
    rows = {row["pr"]: row for row in plan["steps"]}
    order = [pr for group in plan["groups"] for pr in group["prs"]]
    check(order, plan["order"], "Stack membership")
    for group in plan["groups"]:
        base = group["base"]
        current = tips[base]
        updates = []
        check(tree(repo, current), group["baseBefore"], f"{group['id']} before")
        target = base
        for pr in group["prs"]:
            row = rows[pr]
            source = tips[pr]
            check(row["target"], target, f"#{pr} parent")
            check(tree(repo, source), row["headTreeBefore"], f"#{pr} before update")
            parent = tips[target]
            if git(repo, "merge-base", parent, source) != parent:
                git(repo, "switch", "--detach", source)
                git(repo, "merge", "--no-edit", "-m", f"Update #{pr} from {target}", parent)
                source = git(repo, "rev-parse", "HEAD")
                tips[pr] = source
                updates.append(pr)
            check(tree(repo, source), row["headTreeAfter"], f"#{pr} after update")
            check(tree(repo, current), row["targetTreeBefore"], f"#{pr} before squash")
            # Apply just this member's diff atop the preceding squash.
            # Its original parent includes updates from earlier groups.
            change = git(repo, "commit-tree", tree(repo, source), "-p", parent,
                         "-m", f"Squash #{pr} into {base}")
            git(repo, "switch", "--detach", current)
            git(repo, "cherry-pick", change)
            current = git(repo, "rev-parse", "HEAD")
            actual = tree(repo, current)
            check(actual, row["targetTreeAfter"], f"#{pr} after squash")
            print(f"Group {group['id']} #{pr} -> {base}  {actual}")
            target = pr
        check(updates, group["updated"], f"{group['id']} branch updates")
        check(tree(repo, current), group["baseAfter"], f"{group['id']} after")
        git(repo, "switch", "--detach", tips[base])
        git(repo, "merge", "--squash", tips[group["prs"][-1]])
        check(git(repo, "write-tree"), group["baseAfter"], f"{group['id']} whole-stack squash")
        git(repo, "commit", "-m", f"Verify whole group {group['id']}")
        tips[base] = current
        for pr in group["prs"]:
            del tips[pr]
    check(set(tips), {"main"}, "Remaining targets")
    check(tree(repo, tips["main"]), plan["tree"], "Stack order")


def main():
    child = read_plan("child-first.json")
    parent = read_plan("parent-first.json")
    stacks = read_plan("stack-order.json")
    for field in ("base", "heads", "tree", "run", "ciCommit", "cohortTree", "cohortCommit", "cohortSize"):
        check(child[field], parent[field], field)
        check(child[field], stacks[field], field)
    with tempfile.TemporaryDirectory() as folder:
        hooks = str(Path(folder) / ".git" / "empty-hooks")
        git(folder, "clone", "-c", f"core.hooksPath={hooks}", "--quiet", "--no-tags", REMOTE, ".")
        git(folder, "config", "user.name", "Landing verification")
        git(folder, "config", "user.email", "verify@example.invalid")
        git(folder, "config", "commit.gpgSign", "false")
        git(folder, "config", "gc.auto", "0")
        fetch_inputs(folder, child)
        verify_metrics(folder, child)
        child_first(folder, child)
        updates = child_first(folder, child, update_branches=True)
        parent_first(folder, parent)
        stack_order(folder, stacks)
    count = len(child["heads"])
    print(f"Updated {len(updates)} branches before their squashes in the second pass.")
    print("Updated PRs " + json.dumps(updates))
    print(f"Verified all {count} PRs in four passes, with {4*count} matching trees.")
    print(f"Final tree {child['tree']} matches CI run {child['run']}.")


if __name__ == "__main__":
    main()


