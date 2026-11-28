"""Single-coder engine tests with the model and Aider faked. No LangGraph needed. Run: `pytest -q tests/test_single.py`."""
import json
import subprocess

import pytest

from orch import aider_runner, llm, single
from orch.config import S


@pytest.fixture
def repo(tmp_path, monkeypatch):
    for k in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{k}_NAME", "t")
        monkeypatch.setenv(f"GIT_{k}_EMAIL", "t@t")
    r = tmp_path / "proj"
    r.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=r, check=True)
    (r / "README.md").write_text("hi\n")
    subprocess.run(["git", "add", "-A"], cwd=r, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=r, check=True)
    monkeypatch.setattr(S, "runs_dir", str(tmp_path / "runs"))
    return r


def finder(files=("hello.txt",), seen=None):
    def chat_json(model, messages, retries=2, **kw):
        if seen is not None:
            seen.append((model, kw.get("base"), messages[-1]["content"]))
        return {"summary": "make hello good", "files_to_edit": list(files), "context_files": [], "steps": ["write it"]}, "{}"
    return chat_json


def coder(contents, calls=None):
    n = {"i": 0}

    def run_aider(wt, model, instruction, files, read_only, log_dir, **kw):
        if calls is not None:
            calls.append((model, kw.get("base"), instruction))
        text = contents[min(n["i"], len(contents) - 1)]
        n["i"] += 1
        if text is not None:
            (wt / "hello.txt").write_text(text)
        return 0, "ok"
    return run_aider


def test_passes_on_first_try_with_one_model_for_everything(repo, monkeypatch):
    seen, calls = [], []
    monkeypatch.setattr(llm, "chat_json", finder(seen=seen))
    monkeypatch.setattr(aider_runner, "run_aider", coder(["good\n"], calls))
    meta = single.run_single(str(repo), "make it good", model="m1", base="http://h:1/v1",
                             check_cmds=["grep -q good hello.txt"], run_id="r1")
    assert meta["status"] == "passed" and meta["verified"] is True and meta["id"] == "r1"
    assert seen[0][:2] == ("m1", "http://h:1/v1") and calls[0][:2] == ("m1", "http://h:1/v1")
    out = subprocess.run(["git", "show", f"{meta['branch']}:hello.txt"], cwd=repo, capture_output=True, text=True)
    assert out.stdout == "good\n" and not (repo / "hello.txt").exists()   # the checkout is untouched
    kinds = [json.loads(l)["kind"] for l in (repo.parent / "runs" / "r1" / "events.jsonl").read_text().splitlines()]
    assert kinds == ["preflight", "plan", "code", "check", "finish"]


def test_repairs_after_failing_checks_then_passes(repo, monkeypatch):
    calls = []
    monkeypatch.setattr(llm, "chat_json", finder())
    monkeypatch.setattr(aider_runner, "run_aider", coder(["bad\n", "good\n"], calls))
    meta = single.run_single(str(repo), "t", model="m", base="b", check_cmds=["grep -q good hello.txt"])
    assert meta["status"] == "passed" and meta["cycles"] == 1
    assert "previous attempt" in calls[1][2] and "Checks failed" in calls[1][2]


def test_stops_when_the_same_failure_repeats(repo, monkeypatch):
    monkeypatch.setattr(llm, "chat_json", finder())
    monkeypatch.setattr(aider_runner, "run_aider", coder(["bad\n", "bad2\n", "bad3\n"]))
    meta = single.run_single(str(repo), "t", model="m", base="b", check_cmds=["grep -q good hello.txt"], max_repairs=5)
    assert meta["status"] == "failed" and "same failure twice" in meta["reason"]


def test_gives_up_after_max_repairs(repo, monkeypatch):
    monkeypatch.setattr(llm, "chat_json", finder())
    monkeypatch.setattr(aider_runner, "run_aider", coder(["first\n", "second\n", "third\n"]))
    meta = single.run_single(str(repo), "t", model="m", base="b", check_cmds=["cat hello.txt; false"], max_repairs=1)
    assert meta["status"] == "failed" and "after 1 repair round" in meta["reason"]


def test_setup_runs_once_and_failure_is_an_error(repo, monkeypatch):
    monkeypatch.setattr(llm, "chat_json", finder())
    monkeypatch.setattr(aider_runner, "run_aider", coder(["good\n"]))
    meta = single.run_single(str(repo), "t", model="m", base="b", setup_cmds=["exit 3"])
    assert meta["status"] == "error" and "setup command failed (exit 3)" in meta["reason"]
    meta = single.run_single(str(repo), "t", model="m", base="b", setup_cmds=["true"], check_cmds=["true"])
    assert meta["status"] == "passed"


def test_refuses_plans_that_are_too_wide_or_empty(repo, monkeypatch):
    monkeypatch.setattr(llm, "chat_json", finder(files=[f"f{i}.py" for i in range(4)]))
    meta = single.run_single(str(repo), "t", model="m", base="b", max_files=3)
    assert meta["status"] == "failed" and "limit 3" in meta["reason"]
    monkeypatch.setattr(llm, "chat_json", finder(files=[]))
    assert single.run_single(str(repo), "t", model="m", base="b")["status"] == "failed"


def test_no_changes_is_a_failure_and_model_errors_are_errors(repo, monkeypatch):
    monkeypatch.setattr(llm, "chat_json", finder())
    monkeypatch.setattr(aider_runner, "run_aider", coder([None]))
    assert "no changes" in single.run_single(str(repo), "t", model="m", base="b")["reason"]

    def boom(*a, **k):
        raise RuntimeError("model host down")
    monkeypatch.setattr(llm, "chat_json", boom)
    meta = single.run_single(str(repo), "t", model="m", base="b")
    assert meta["status"] == "error" and "model host down" in meta["reason"]
