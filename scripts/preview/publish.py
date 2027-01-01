"""Publish the verified README preview set to refs/heads/readme-previews.

The publish job receives the verified 45-file set as an artifact and runs this
script from the trusted main commit of the workflow run.  The artifact is
treated strictly as data: the preview directory is verified again against the
frozen manifest before anything is committed or pushed.

Only refs/heads/readme-previews is updated, in a fresh temporary git directory,
with one ordinary (non-force) push:

  * no existing branch -> a new root commit containing exactly the 45 files
    under preview/;
  * existing branch -> a new commit on top of the branch tip with the same
    45-file tree;
  * unchanged tree -> no commit and no push, success;
  * unexpected branch content -> error without touching the branch;
  * current main has moved past --main-sha -> stale run, skipped successfully;
  * rejected push (concurrent update) -> error without force, branch intact.

  python3 scripts/preview/publish.py \
      --preview-dir /tmp/preview --remote https://github.com/Relorer/fiio-disc-host.git \
      --source-sha <run sha> --main-sha <run sha>

GITHUB_TOKEN, when present, is passed to git only through environment config
(an HTTP extraheader), never through the remote URL, .git/config or logs.
"""
from __future__ import annotations

import argparse
import base64
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import cli_io  # noqa: E402
import readme_assets as assets  # noqa: E402

BRANCH = "readme-previews"
BRANCH_REF = f"refs/heads/{BRANCH}"
MAIN_REF = "refs/heads/main"
COMMIT_NAME = "github-actions[bot]"
COMMIT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com"
_SHA = re.compile(r"^[0-9a-f]{40,64}$")


class PublishError(Exception):
    """Raised when publishing must stop without modifying the branch."""


@dataclass(frozen=True)
class PublishResult:
    status: str          # published | unchanged | skipped
    reason: str
    branch_sha: str      # tip of readme-previews after the run (or "")
    committed: bool

    @property
    def published(self) -> bool:
        return self.status == "published"


def _git(args, cwd=None, env=None, check=True):
    completed = subprocess.run(
        ["git", *args],
        cwd=str(cwd) if cwd is not None else None,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        universal_newlines=True,
    )
    if check and completed.returncode != 0:
        detail = completed.stderr.strip() or completed.stdout.strip()
        raise PublishError(f"git {' '.join(args)} failed: {detail}")
    return completed


def _base_env() -> dict:
    env = os.environ.copy()
    env.update({
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_AUTHOR_NAME": COMMIT_NAME,
        "GIT_AUTHOR_EMAIL": COMMIT_EMAIL,
        "GIT_COMMITTER_NAME": COMMIT_NAME,
        "GIT_COMMITTER_EMAIL": COMMIT_EMAIL,
    })
    return env


def _with_auth(env: dict, remote: str, token) -> dict:
    """Attach an HTTP auth header via environment-only git config."""
    if not token or not remote.startswith("https://"):
        return env
    parts = urlsplit(remote)
    if not parts.scheme or not parts.netloc:
        return env
    basic = base64.b64encode(f"x-access-token:{token}".encode("utf-8")).decode("ascii")
    env = env.copy()
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = f"http.{parts.scheme}://{parts.netloc}/.extraheader"
    env["GIT_CONFIG_VALUE_0"] = f"AUTHORIZATION: basic {basic}"
    return env


def _ls_remote(remote: str, env: dict) -> dict:
    output = _git(
        ["ls-remote", "--heads", remote, MAIN_REF, BRANCH_REF],
        env=env,
    ).stdout
    refs = {}
    for line in output.splitlines():
        if not line.strip():
            continue
        sha, ref = line.split("\t", 1)
        refs[ref] = sha
    return refs


def _main_is_current(remote: str, main_sha: str, env: dict) -> bool:
    refs = _ls_remote(remote, env)
    return refs.get(MAIN_REF) == main_sha


def _validate_branch_tree(workdir: Path, rev: str, env: dict) -> str:
    """Return the tree SHA of rev after checking its content is the 45 files."""
    listing = _git(
        ["ls-tree", "-r", "-z", rev], cwd=workdir, env=env
    ).stdout
    entries = {}
    for raw in listing.split("\0"):
        if not raw:
            continue
        meta, path = raw.split("\t", 1)
        mode, kind, sha = meta.split(" ", 2)
        entries[path] = (mode, kind, sha)
    expected = set(assets.EXPECTED_PATHS)
    present = set(entries)
    problems = []
    for path in sorted(expected - present):
        problems.append(f"missing {path}")
    for path in sorted(present - expected):
        problems.append(f"unexpected {path}")
    for path in sorted(present & expected):
        mode, kind, _ = entries[path]
        if kind != "blob" or mode != "100644":
            problems.append(f"unexpected entry {path} ({mode} {kind})")
    if problems:
        raise PublishError(
            f"unexpected content on {BRANCH_REF}: " + ", ".join(problems)
        )
    return _git(["rev-parse", f"{rev}^{{tree}}"], cwd=workdir, env=env).stdout.strip()


def _build_tree(workdir: Path, preview_dir: Path, env: dict) -> str:
    """Stage the verified preview directory into workdir and return its tree."""
    destination = workdir / "preview"
    shutil.copytree(str(preview_dir), str(destination))
    _git(["add", "--force", "--", "preview"], cwd=workdir, env=env)
    tree = _git(["write-tree"], cwd=workdir, env=env).stdout.strip()
    listing = _git(
        ["ls-tree", "-r", "-z", tree], cwd=workdir, env=env
    ).stdout
    paths = sorted(
        entry.split("\t", 1)[1]
        for entry in listing.split("\0")
        if entry
    )
    if paths != sorted(assets.EXPECTED_PATHS):
        raise PublishError("staged tree does not match the preview manifest")
    return tree


def _check_sha(value: str, label: str) -> str:
    if not isinstance(value, str) or not _SHA.match(value):
        raise PublishError(f"{label} must be a full commit SHA: {value!r}")
    return value


def publish(preview_dir, remote: str, source_sha: str, main_sha: str,
            token=None) -> PublishResult:
    """Publish the verified preview directory to refs/heads/readme-previews."""
    preview_dir = Path(preview_dir)
    _check_sha(source_sha, "source SHA")
    _check_sha(main_sha, "main SHA")
    assets.verify_preview_dir(preview_dir)

    env = _with_auth(_base_env(), remote, token)
    refs = _ls_remote(remote, env)
    if refs.get(MAIN_REF) != main_sha:
        return PublishResult(
            "skipped",
            "main moved past the run SHA; stale run does not publish",
            refs.get(BRANCH_REF, ""),
            False,
        )

    with tempfile.TemporaryDirectory(prefix="preview-publish-") as tmp:
        workdir = Path(tmp)
        _git(["init", "-q"], cwd=workdir, env=env)
        tip = refs.get(BRANCH_REF)
        if tip:
            _git(
                ["fetch", "-q", "--no-tags", "--depth=1", remote,
                 f"{BRANCH_REF}:refs/remotes/origin/{BRANCH}"],
                cwd=workdir, env=env,
            )
            tip = _git(
                ["rev-parse", f"refs/remotes/origin/{BRANCH}"],
                cwd=workdir, env=env,
            ).stdout.strip()
            tip_tree = _validate_branch_tree(workdir, tip, env)
        else:
            tip_tree = None

        tree = _build_tree(workdir, preview_dir, env)
        if tip and tree == tip_tree:
            return PublishResult(
                "unchanged", "preview tree already matches branch tip", tip, False
            )

        message = f"Update README previews for {source_sha[:12]}"
        commit_args = ["commit-tree", tree, "-m", message]
        if tip:
            commit_args.extend(["-p", tip])
        commit = _git(commit_args, cwd=workdir, env=env).stdout.strip()

        if not _main_is_current(remote, main_sha, env):
            return PublishResult(
                "skipped",
                "main moved past the run SHA before push; stale run does not publish",
                tip or "",
                False,
            )

        pushed = _git(
            ["push", "--porcelain", "--no-verify", remote,
             f"{commit}:{BRANCH_REF}"],
            cwd=workdir, env=env, check=False,
        )
        if pushed.returncode != 0:
            detail = (pushed.stderr.strip() or pushed.stdout.strip()).splitlines()
            summary = detail[-1] if detail else "push rejected"
            raise PublishError(
                f"push to {BRANCH_REF} was rejected (concurrent update?): {summary}"
            )
        return PublishResult(
            "published", "pushed verified previews", commit, True
        )


def _write_outputs(result: PublishResult) -> None:
    output_path = os.environ.get("GITHUB_OUTPUT")
    if not output_path:
        return
    lines = [
        f"result={result.status}",
        f"published={'true' if result.published else 'false'}",
        f"branch_sha={result.branch_sha}",
        f"reason={result.reason}",
    ]
    with open(output_path, "a", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")


def main(argv=None) -> int:
    cli_io.configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--preview-dir", required=True,
                        help="verified preview/ directory (45 managed files)")
    parser.add_argument("--remote", required=True, help="git remote URL or path")
    parser.add_argument("--source-sha", required=True,
                        help="full SHA of the sources the previews were built from")
    parser.add_argument("--main-sha", required=True,
                        help="full main SHA of the workflow run (stale check)")
    args = parser.parse_args(argv)
    try:
        result = publish(
            args.preview_dir,
            args.remote,
            args.source_sha,
            args.main_sha,
            token=os.environ.get("GITHUB_TOKEN"),
        )
    except (PublishError, assets.PreviewError) as exc:
        print(f"publish: {exc}", file=sys.stderr)
        return 1
    print(f"publish: {result.status}: {result.reason}")
    if result.branch_sha:
        print(f"publish: {BRANCH_REF} at {result.branch_sha}")
    _write_outputs(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
