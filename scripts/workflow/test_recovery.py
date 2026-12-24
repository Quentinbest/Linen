"""WF6–7, WF17–20. Exercise real disposable Git worktrees without GitHub writes."""

import contextlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from . import checkpoint, inspect, remote, state


def connection(*items):
    return {"nodes": list(items), "pageInfo": {"hasNextPage": False}}


class Recovery(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        self.git("init", "-q", "-b", "stage")
        Path(".gitignore").write_text("/.local/workflow/\n")
        self.book = Path("sample")
        self.book.write_text("base")
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
        head = self.git("rev-parse", "HEAD").strip()
        self.pr = {
            "number": 42, "state": "OPEN", "baseRefName": "main", "updatedAt": "t0",
            "headRepository": {"nameWithOwner": "Quentinbest/Linen"},
            "headRefName": "stage", "headRefOid": head, "reviews": connection(),
            "commits": connection({"commit": {"oid": head, "statusCheckRollup": {
                "state": "SUCCESS", "contexts": connection({"name": "build"})}}}),
            "comments": connection(), "reviewThreads": connection(),
        }
        mock = patch.object(remote, "fetch", return_value=self.pr)
        self.fetch = mock.start()
        self.addCleanup(mock.stop)
        self.record = Path(".local/workflow/tasks/demo/1.json")

    @staticmethod
    def git(*args):
        return subprocess.check_output(["git", *args], text=True)

    def call(self, main, *args):
        output = io.StringIO()
        with patch("sys.argv", ["tool", *args]), contextlib.redirect_stdout(output):
            code = main()
        return code, output.getvalue()

    def save(self, revision=0, *args):
        self.call(checkpoint.main, "demo", "--previous", str(revision), "--scope", "test",
                  "--authority-ref", "original grant", "--done", "investigation",
                  "--blocker", "review pending", "--evidence", "test receipt",
                  "--next", "check review", "--github", *args)

    def read(self, *args):
        code, output = self.call(inspect.main, "demo", *args)
        return code, json.loads(output)

    def reasons(self):
        code, report = self.read("--authority", "current", "--github")
        self.assertEqual(code, 2)
        return report["reconcile"]

    def test_missing_record_recovers_branch_and_pr_without_writing(self):
        code, report = self.read("--github")
        self.assertEqual(code, 2)
        self.assertIn("missing checkpoint", report["reconcile"])
        self.assertEqual(report["remote"]["number"], 42)
        self.fetch.assert_called_once_with("stage", None)
        self.assertFalse(Path(".local").exists())

    def test_immutable_handoff_and_concurrent_save(self):
        self.save()
        before = self.record.read_bytes()
        self.assertEqual(self.record.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.record.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.git("status", "--porcelain"), "")
        code, report = self.read("--authority", "current", "--github")
        self.assertEqual(code, 0)
        self.assertEqual(report["history_only"]["done"], ["investigation"])
        with self.assertRaises(ValueError):
            self.save()
        with self.assertRaises(FileExistsError):
            state.append("demo", 0, {})
        self.save(1)
        self.assertEqual(self.record.read_bytes(), before)
        self.assertEqual(state.latest("demo")[0], 2)

    def test_fresh_authority_required_even_for_identical_snapshot(self):
        self.save()
        for authority in ("unknown", "revoked"):
            code, report = self.read("--authority", authority, "--github")
            self.assertEqual(code, 2)
            self.assertIn(authority, report["reconcile"][0])
        offline = self.read()[1]["reconcile"]
        self.assertIn("GitHub unknown", offline)
        self.assertNotIn("remote changed", offline)

    def test_second_edit_and_unrelated_files_are_preserved(self):
        self.book.write_text("first")
        other = Path("new file")
        other.write_text("unrelated")
        self.save()
        self.book.write_text("other")
        self.assertIn("source changed", self.reasons())
        self.book.write_text("first")
        other.write_text("untracked")
        self.assertIn("source changed", self.reasons())
        self.assertEqual(other.read_text(), "untracked")
        self.assertEqual(self.book.read_text(), "first")

    def test_index_and_branch_drift(self):
        self.save()
        self.book.write_text("staged")
        self.git("add", "sample")
        self.book.write_text("base")
        self.assertIn("index changed", self.reasons())
        self.git("switch", "-qc", "different")
        self.assertIn("branch changed", self.reasons())
        with self.assertRaises(ValueError):
            self.save(1)
        self.assertEqual(self.git("show", ":sample"), "staged")

    def test_contradictory_remote_and_thread_changes(self):
        self.save()
        self.pr["headRefOid"] = "a" * 40
        self.assertIn("PR conflict or closed", self.reasons())
        self.pr["headRefOid"] = self.git("rev-parse", "HEAD").strip()
        self.pr["reviewThreads"] = connection({"id": "old", "isResolved": False})
        self.assertIn("unresolved threads", self.reasons())
        self.pr["reviewThreads"]["nodes"][0]["isResolved"] = True
        self.assertIn("remote changed", self.reasons())
        self.pr["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"] = "FAILURE"
        self.assertIn("inspect individual checks", self.reasons())
        with self.assertRaises(ValueError):
            self.save(1, "--pr", "43")

    def test_new_pr_after_interruption(self):
        self.fetch.return_value = None
        self.save()
        self.fetch.return_value = self.pr
        self.assertIn("remote changed", self.reasons())
        self.save(1)
        self.fetch.return_value = None
        self.assertIn("GitHub unknown", self.reasons())
        self.fetch.assert_called_with("stage", 42)

    def test_incomplete_remote_never_counts_as_current(self):
        self.save()
        self.pr["comments"]["pageInfo"]["hasNextPage"] = True
        self.assertIn("GitHub unknown", self.reasons())
        self.fetch.side_effect = subprocess.TimeoutExpired("gh", 1)
        self.assertIn("GitHub unknown", self.reasons())

    def test_untrusted_record_cannot_supply_query_arguments(self):
        self.save()
        data = json.loads(self.record.read_text())
        data["remote"]["number"] = "untrusted"
        self.record.write_text(json.dumps(data))
        self.fetch.reset_mock()
        with self.assertRaises(ValueError):
            self.read("--github")
        self.fetch.assert_not_called()

    def test_manual_reconstruction_for_missing_ignore_rule(self):
        Path(".gitignore").write_text("")
        with self.assertRaises(subprocess.CalledProcessError):
            self.save()
        self.assertFalse(self.record.exists())

    def test_private_storage_and_corruption(self):
        with self.assertRaises(ValueError):
            state.latest("../escape")
        Path(".local").symlink_to(Path.cwd(), target_is_directory=True)
        with self.assertRaises(ValueError):
            self.save()
        Path(".local").unlink()
        self.save()
        self.record.write_text("{")
        with self.assertRaises(ValueError):
            self.save(1)
        self.assertEqual(self.record.read_text(), "{")
        self.git("add", "-f", str(self.record))
        with self.assertRaisesRegex(ValueError, "tracked"):
            self.read()
