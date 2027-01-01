"""Tests for idempotent publication to refs/heads/readme-previews."""

from __future__ import annotations

import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
PREVIEW_SCRIPTS = HERE.parent
sys.path.insert(0, str(PREVIEW_SCRIPTS))

import publish  # noqa: E402
import readme_assets as assets  # noqa: E402

SOURCE_SHA = "a" * 40
SOURCE_SHA_2 = "b" * 40


def make_png(color=(24, 64, 96, 255)):
    image = Image.new("RGBA", assets.PNG_SIZE, color)
    alpha = Image.new("L", assets.PNG_SIZE, 0)
    ImageDraw.Draw(alpha).ellipse(
        (0, 0, assets.PNG_SIZE[0] - 1, assets.PNG_SIZE[1] - 1), fill=255
    )
    image.putalpha(alpha)
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()


def make_jpeg(color=(90, 40, 20)):
    image = Image.new("RGB", (64, 48), color)
    buffer = io.BytesIO()
    image.save(buffer, "JPEG")
    return buffer.getvalue()


PNG_A = make_png()
PNG_B = make_png((200, 30, 40, 255))
JPEG_A = make_jpeg()
JPEG_B = make_jpeg((10, 160, 80))


def preview_files(png=None, jpeg=None, omit=(), overrides=None, extra=()):
    """Return {repo relative path: bytes} for the managed 45-file set."""
    files = {}
    for relative in assets.EXPECTED_PATHS:
        if relative in omit:
            continue
        if relative in (overrides or {}):
            files[relative] = overrides[relative]
        elif relative.endswith(".png"):
            files[relative] = png or PNG_A
        else:
            files[relative] = jpeg or JPEG_A
    for path, data in extra:
        files[path] = data
    return files


def write_preview(root: Path, files=None) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    for relative, data in (files or preview_files()).items():
        target = root / relative[len("preview/"):]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return root


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp())
        empty_config = self.temp / "empty.gitconfig"
        empty_config.write_text("", encoding="utf-8")
        patcher = mock.patch.dict(os.environ, {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(empty_config),
        })
        patcher.start()
        self.addCleanup(patcher.stop)
        self.remote = self.make_bare()
        self.main_sha = self.create_commit(
            self.remote, "main", {"main.txt": b"main\n"}
        )
        self.preview = write_preview(self.temp / "preview")

    def tearDown(self):
        shutil.rmtree(str(self.temp))

    def git(self, args, cwd=None, check=True):
        completed = subprocess.run(
            ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
             "-c", "commit.gpgsign=false", *args],
            cwd=str(cwd) if cwd is not None else None,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=os.environ.copy(),
        )
        if check and completed.returncode != 0:
            raise AssertionError(
                f"git {args} failed: {completed.stderr.decode()}"
            )
        return completed

    def make_bare(self):
        path = Path(tempfile.mkdtemp(dir=str(self.temp))) / "remote.git"
        self.git(["init", "-q", "--bare", "--initial-branch=main", str(path)])
        return path

    def create_commit(self, remote, branch, files, parent=None, message="test"):
        """Create a commit with files in a scratch repo and push it to branch."""
        work = Path(tempfile.mkdtemp(dir=str(self.temp)))
        self.git(["init", "-q"], cwd=work)
        for relative, data in files.items():
            target = work / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(data, str):
                target.write_text(data, encoding="utf-8")
            else:
                target.write_bytes(data)
        self.git(["add", "-A"], cwd=work)
        tree = self.git(["write-tree"], cwd=work).stdout.decode().strip()
        args = ["commit-tree", tree, "-m", message]
        if parent:
            self.git(["fetch", "-q", str(remote), f"refs/heads/{branch}"],
                     cwd=work)
            args.extend(["-p", parent])
        commit = self.git(args, cwd=work).stdout.decode().strip()
        self.git(["push", "-q", str(remote), f"{commit}:refs/heads/{branch}"],
                 cwd=work)
        return commit

    def refs(self, remote=None):
        remote = remote or self.remote
        output = self.git(
            [f"--git-dir={remote}", "for-each-ref",
             "--format=%(refname) %(objectname)"]
        ).stdout.decode()
        result = {}
        for line in output.splitlines():
            ref, sha = line.split(" ", 1)
            result[ref] = sha
        return result

    def tree_paths(self, rev, remote=None):
        remote = remote or self.remote
        output = self.git(
            [f"--git-dir={remote}", "ls-tree", "-r", "--name-only", rev]
        ).stdout.decode()
        return sorted(output.splitlines())

    def parents(self, rev):
        output = self.git(
            [f"--git-dir={self.remote}", "rev-list", "--parents", "-n", "1", rev]
        ).stdout.decode().split()
        return output[1:]

    def commit_count(self, rev):
        output = self.git(
            [f"--git-dir={self.remote}", "rev-list", "--count", rev]
        ).stdout.decode().strip()
        return int(output)

    def blob(self, rev, path):
        return self.git(
            [f"--git-dir={self.remote}", "cat-file", "blob", f"{rev}:{path}"]
        ).stdout

    def publish(self, preview=None, source_sha=SOURCE_SHA, main_sha=None,
                remote=None):
        return publish.publish(
            preview or self.preview,
            str(remote or self.remote),
            source_sha,
            main_sha or self.main_sha,
        )

    def test_first_publish_creates_only_target_branch_with_root_commit(self):
        result = self.publish()
        self.assertEqual(result.status, "published")
        self.assertTrue(result.committed)
        self.assertEqual(result.branch_sha, self.refs()["refs/heads/readme-previews"])
        self.assertEqual(self.refs(), {
            "refs/heads/main": self.main_sha,
            "refs/heads/readme-previews": result.branch_sha,
        })
        self.assertEqual(self.parents(result.branch_sha), [])
        self.assertEqual(self.tree_paths(result.branch_sha),
                         sorted(assets.EXPECTED_PATHS))
        message = self.git([
            f"--git-dir={self.remote}", "log", "-1", "--format=%B",
            result.branch_sha,
        ]).stdout.decode().strip()
        self.assertIn(SOURCE_SHA[:12], message)
        for relative in assets.EXPECTED_PATHS:
            local = self.preview / relative[len("preview/"):]
            self.assertEqual(self.blob(result.branch_sha, relative),
                             local.read_bytes(), relative)

    def test_second_publish_with_unchanged_tree_keeps_branch_tip(self):
        first = self.publish()
        second = self.publish()
        self.assertEqual(second.status, "unchanged")
        self.assertFalse(second.committed)
        self.assertEqual(second.branch_sha, first.branch_sha)
        self.assertEqual(self.commit_count(first.branch_sha), 1)
        self.assertEqual(self.refs(), {
            "refs/heads/main": self.main_sha,
            "refs/heads/readme-previews": first.branch_sha,
        })

    def test_one_changed_frame_adds_one_commit_and_one_file(self):
        first = self.publish()
        changed = write_preview(
            self.temp / "preview2",
            preview_files(overrides={"preview/01-main-idle.png": PNG_B}),
        )
        second = self.publish(preview=changed, source_sha=SOURCE_SHA_2)
        self.assertEqual(second.status, "published")
        self.assertEqual(self.parents(second.branch_sha), [first.branch_sha])
        self.assertEqual(self.commit_count(second.branch_sha), 2)
        self.assertEqual(
            self.git([
                f"--git-dir={self.remote}", "diff", "--name-only",
                first.branch_sha, second.branch_sha,
            ]).stdout.decode().splitlines(),
            ["preview/01-main-idle.png"],
        )
        self.assertEqual(self.tree_paths(second.branch_sha),
                         sorted(assets.EXPECTED_PATHS))
        self.assertEqual(self.blob(second.branch_sha, "preview/01-main-idle.png"),
                         PNG_B)
        message = self.git([
            f"--git-dir={self.remote}", "log", "-1", "--format=%B",
            second.branch_sha,
        ]).stdout.decode().strip()
        self.assertIn(SOURCE_SHA_2[:12], message)
        self.assertNotIn(SOURCE_SHA[:12], message)
        # Publishing the new tree again is a no-op.
        third = self.publish(preview=changed, source_sha=SOURCE_SHA_2)
        self.assertEqual(third.status, "unchanged")
        self.assertEqual(third.branch_sha, second.branch_sha)
        self.assertEqual(self.refs()["refs/heads/main"], self.main_sha)

    def test_incomplete_or_extra_preview_set_is_rejected(self):
        cases = [
            preview_files(omit={"preview/01-main-idle.png"}),
            preview_files(extra=[("preview/99-extra.png", PNG_A)]),
            preview_files(extra=[("README-extra.md", b"x")]),
        ]
        for index, files in enumerate(cases):
            with self.subTest(case=index):
                preview = write_preview(self.temp / f"bad-{index}", files)
                with self.assertRaises(assets.PreviewError):
                    self.publish(preview=preview)
                self.assertEqual(self.refs(), {"refs/heads/main": self.main_sha})

    def test_unexpected_branch_content_is_rejected_without_changes(self):
        expected_files = preview_files()
        scenarios = {
            "extra-file": preview_files(extra=[("preview/extra.png", PNG_A)]),
            "missing-file": preview_files(omit={"preview/ru/27-usb.png"}),
            "wrong-layout": {
                path[len("preview/"):]: data
                for path, data in expected_files.items()
            },
        }
        for name, branch_files in scenarios.items():
            with self.subTest(scenario=name):
                remote = self.make_bare()
                main_sha = self.create_commit(
                    remote, "main", {"main.txt": b"main\n"}
                )
                tip = self.create_commit(remote, "readme-previews", branch_files)
                with self.assertRaises(publish.PublishError) as caught:
                    publish.publish(str(self.preview), str(remote), SOURCE_SHA,
                                    main_sha)
                self.assertIn("unexpected content", str(caught.exception))
                self.assertEqual(self.refs(remote), {
                    "refs/heads/main": main_sha,
                    "refs/heads/readme-previews": tip,
                })

    def test_stale_main_is_skipped_without_writing(self):
        stale = "0" * 40
        result = self.publish(main_sha=stale)
        self.assertEqual(result.status, "skipped")
        self.assertFalse(result.committed)
        self.assertIn("main", result.reason)
        self.assertEqual(self.refs(), {"refs/heads/main": self.main_sha})

        first = self.publish()
        new_main = self.create_commit(
            self.remote, "main", {"main.txt": b"main2\n"}, parent=self.main_sha
        )
        changed = write_preview(
            self.temp / "preview-changed",
            preview_files(overrides={"preview/01-main-idle.png": PNG_B}),
        )
        result = self.publish(preview=changed, source_sha=SOURCE_SHA_2,
                              main_sha=self.main_sha)
        self.assertEqual(result.status, "skipped")
        self.assertEqual(result.branch_sha, first.branch_sha)
        self.assertEqual(self.refs(), {
            "refs/heads/main": new_main,
            "refs/heads/readme-previews": first.branch_sha,
        })
        self.assertEqual(self.commit_count(first.branch_sha), 1)

    def test_concurrent_write_rejects_push_without_force(self):
        first = self.publish()
        changed = write_preview(
            self.temp / "preview-changed",
            preview_files(overrides={"preview/01-main-idle.png": PNG_B}),
        )
        concurrent_files = preview_files(
            overrides={"preview/01-main-idle.png": make_png((5, 5, 5, 255))}
        )
        concurrent = {}

        original_git = publish._git

        def racing_git(args, cwd=None, env=None, check=True):
            if args and args[0] == "push" and not concurrent:
                concurrent["sha"] = self.create_commit(
                    self.remote, "readme-previews", concurrent_files,
                    parent=first.branch_sha, message="concurrent update",
                )
            return original_git(args, cwd=cwd, env=env, check=check)

        with mock.patch.object(publish, "_git", side_effect=racing_git):
            with self.assertRaises(publish.PublishError) as caught:
                self.publish(preview=changed, source_sha=SOURCE_SHA_2)
        self.assertIn("rejected", str(caught.exception))
        self.assertEqual(self.refs(), {
            "refs/heads/main": self.main_sha,
            "refs/heads/readme-previews": concurrent["sha"],
        })
        self.assertEqual(self.parents(concurrent["sha"]), [first.branch_sha])
        self.assertEqual(self.commit_count(concurrent["sha"]), 2)
        self.assertEqual(self.blob(concurrent["sha"], "preview/01-main-idle.png"),
                         concurrent_files["preview/01-main-idle.png"])

    def test_concurrent_branch_creation_on_empty_remote_is_preserved(self):
        concurrent_files = preview_files(png=PNG_B)
        concurrent = {}

        original_git = publish._git

        def racing_git(args, cwd=None, env=None, check=True):
            if args and args[0] == "push" and not concurrent:
                concurrent["sha"] = self.create_commit(
                    self.remote, "readme-previews", concurrent_files,
                    message="concurrent root",
                )
            return original_git(args, cwd=cwd, env=env, check=check)

        with mock.patch.object(publish, "_git", side_effect=racing_git):
            with self.assertRaises(publish.PublishError):
                self.publish()
        self.assertEqual(self.refs(), {
            "refs/heads/main": self.main_sha,
            "refs/heads/readme-previews": concurrent["sha"],
        })
        self.assertEqual(self.parents(concurrent["sha"]), [])
        self.assertEqual(self.blob(concurrent["sha"], "preview/01-main-idle.png"),
                         PNG_B)

    def test_cli_reports_result_to_stdout_and_github_output(self):
        output_file = self.temp / "github-output"
        with mock.patch.dict(os.environ, {"GITHUB_OUTPUT": str(output_file)}):
            code = publish.main([
                "--preview-dir", str(self.preview),
                "--remote", str(self.remote),
                "--source-sha", SOURCE_SHA,
                "--main-sha", self.main_sha,
            ])
        self.assertEqual(code, 0)
        output = output_file.read_text(encoding="utf-8")
        self.assertIn("result=published", output)
        self.assertIn("published=true", output)
        self.assertIn("branch_sha=", output)
        # The source SHA appears only in the commit message, not on the branch.
        self.assertEqual(self.tree_paths("readme-previews"),
                         sorted(assets.EXPECTED_PATHS))

    def test_cli_returns_error_for_missing_preview_file(self):
        preview = self.temp / "broken"
        write_preview(preview, preview_files(omit={"preview/web-card.jpg"}))
        code = publish.main([
            "--preview-dir", str(preview),
            "--remote", str(self.remote),
            "--source-sha", SOURCE_SHA,
            "--main-sha", self.main_sha,
        ])
        self.assertEqual(code, 1)
        self.assertEqual(self.refs(), {"refs/heads/main": self.main_sha})

    def test_auth_header_uses_environment_config(self):
        env = publish._with_auth(publish._base_env(),
                                 "https://github.com/Relorer/fiio-disc-host.git",
                                 "secret-token")
        self.assertEqual(env["GIT_CONFIG_COUNT"], "1")
        self.assertEqual(env["GIT_CONFIG_KEY_0"],
                         "http.https://github.com/.extraheader")
        self.assertIn("AUTHORIZATION: basic ", env["GIT_CONFIG_VALUE_0"])
        self.assertNotIn("secret-token", env["GIT_CONFIG_VALUE_0"])
        plain = publish._with_auth(publish._base_env(), str(self.remote),
                                   "secret-token")
        self.assertNotIn("GIT_CONFIG_COUNT", plain)


if __name__ == "__main__":
    unittest.main()
