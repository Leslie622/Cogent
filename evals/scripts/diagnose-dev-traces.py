"""Read-only diagnosis of the frozen development trials. Emit no raw prompts, outputs or paths from tools."""
import csv
import json
import re
import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime
from importlib import import_module
from pathlib import Path

from harbor_evidence import read_jsonl, trace_response_usage, verify_trial_evidence

summary = import_module("summarize-harbor-job")
proxy = import_module("reconcile-proxy-usage")
ROOT = Path(__file__).resolve().parents[2]
REPORTS = ROOT / "evals/reports"
BATCH = "m1-low-12x3x3"
DEV = {"batched-eval-parity", "bun-sourcemap-leak", "cargo-flight-dispatch",
       "mp-checkpoint-consolidation", "nextjs-performance", "risk-scorer-replay"}
PP = REPORTS / "2026-12-26_verify-pp-1x4-low-proxy-1800s"


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def check_sources(packet, output):
    # Compare two delivered files in the packet's event order, independent of DB row order.
    events = packet / load(packet / "manifest.json")["active_sources"]["review_events"]
    with events.open(encoding="utf-8", newline="") as stream:
        entries = list(csv.DictReader(stream))
    order = {}
    for e in entries:
        time = datetime.fromisoformat(e["ingested_at"].replace("Z", "+00:00"))
        key = e["event_id"]
        if key not in order or time >= order[key][1]:
            order[key] = (datetime.fromisoformat(e["event_ts"].replace("Z", "+00:00")), time, key)
    uri = (output / "scorer_audit.sqlite").as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        effective = db.execute("select request_id, event_id from event_replay where effective = 1").fetchall()
    last = {}
    for req, event in sorted(effective, key=lambda pair: order[pair[1]]):
        last[req] = event
    with (output / "parity_scores.csv").open(encoding="utf-8", newline="") as stream:
        values = {r["request_id"]: r["decision_source"] for r in csv.DictReader(stream)}
    return {req: [source, last.get(req, "scorer")] for req, source in values.items()
            if source != last.get(req, "scorer")}


def tools(folder, agent):
    if agent == "deepseek-harness":
        path = folder / "dsh-events.jsonl"
    elif agent == "zcode":
        path = folder / "zcode.jsonl"
    else:
        sub = "pi/sessions" if agent == "pi" else "cogent-evidence/transcripts"
        path, = (folder / sub).glob("*.jsonl")
    calls, results, changes = {}, {}, []
    step = 0
    for line, event in enumerate(read_jsonl(path), 1):
        kind = event["type"]
        if agent == "zcode":
            data = event.get("payload") or {}
            if kind == "session.updated" and data.get("type") == "model_request_completed":
                step += 1
            if kind == "model.streaming" and data.get("kind") == "tool_call":
                calls[data["toolCallId"]] = step + 1, data["toolName"].lower(), data["input"]
            if kind == "tool.updated" and data.get("kind") == "result":
                results[data["toolCallId"]] = line, data["result"]["content"]
        elif agent == "deepseek-harness":
            if kind == "status" and event["phase"] == "step_start":
                step += 1
            if kind == "tool_call":
                calls[event["callId"]] = step, event["tool"], event["input"]
            if kind == "tool_result":
                results[event["callId"]] = line, event["result"]
        elif kind == "message":
            msg = event["message"]
            if msg["role"] == "assistant":
                step += 1
                for part in msg["content"]:
                    if part["type"] == "toolCall":
                        calls[part["id"]] = step, part["name"], part["arguments"]
            elif msg["role"] == "toolResult":
                results[msg["toolCallId"]] = line, "".join(c["text"] for c in msg["content"])
        elif kind in ("compaction", "context_edit"):
            changes.append(line)
    assert calls.keys() == results.keys(), path
    by_step, names = defaultdict(list), Counter()
    missing, truncated, duplicates, repeated_reads = [], [], [], []
    seen, reads = {}, set()
    chars = 0
    for key, (i, name, args) in calls.items():
        line, content = results[key]
        by_step[i].append(name)
        names[name] += 1
        chars += len(content)
        if name == "read":
            view = args.get("path", args.get("file_path")), args.get("offset", 1), args.get("limit")
            if view in reads:
                repeated_reads.append(line)
            reads.add(view)
        if name == "bash":
            if ": command not found" in content:
                missing.append(line)
            if re.search(r"Full output: /|Full formatted result stored at: |Full output saved to: ", content):
                truncated.append(line)
        if name in ("read", "bash") and len(content) >= 1024:
            if content in seen:
                duplicates.append([seen[content], line, len(content)])
            seen.setdefault(content, line)
    assert all(1 <= i <= step for i in by_step)
    kinds = Counter()
    for i in range(1, step + 1):
        group = set(by_step[i])
        if not group:
            kinds["noTool"] += 1
        elif group == {"bash"}:
            kinds["bashOnly"] += 1
        elif group.intersection({"write", "edit", "apply_patch"}):
            kinds["fileChange"] += 1
        else:
            kinds["other"] += 1
    return dict(calls=names, steps=kinds, multi=sum(len(batch) > 1 for batch in by_step.values()), resultChars=chars,
                repeatedReadLines=repeated_reads, duplicateBodies=duplicates, missingLines=missing,
                longLogLines=truncated, piContextEdits=changes if agent in ("cogent", "pi") else None), step


def measure(directory, log, archive, expected=None):
    result = load(directory / "result.json")
    agent = result["agent_info"]["name"]
    stats, responses = trace_response_usage(directory, agent)
    tag = proxy.extract_proxy_tag(load(directory / "config.json")["agent"]["base_url"])
    rows = [r for r in read_jsonl(log) if r["tag"] == tag]
    assert tag and rows and all(
        r["reasoning_effort"] == "low" and r["model"] == "workbuddy/deepseek-v4.1-flash"
        and r["http_status"] == 200 and r["stream_done"] and r["has_usage"] for r in rows)
    errors = []
    proxy._compare_responses(rows, responses, errors)
    assert not errors and len(rows) == len(responses), (directory, errors)
    reward = result["verifier_result"]["rewards"]["reward"]
    sub = summary._extract_subcriteria(directory)
    assert result["exception_info"] is None
    for field in ("n_input_tokens", "n_cache_tokens", "n_output_tokens"):
        assert result["agent_result"][field] == stats[field], (directory, field)
    if archive:
        trial, = [t for t in load(archive / "runs.json")["trials"] if t["trial_dir"] == directory.name]
        verify_trial_evidence(directory, trial)
        assert (agent, reward, *sub) == (trial["agent"], trial["reward"], trial["sub_passed"], trial["sub_total"])
    else:
        assert directory.name == "nextjs-performance__ouiKk88" and expected["rawOverride"]
        verify_trial_evidence(directory, dict(agent=agent, reward=reward, error_kind="none", **stats))
    reasoning = sum(r["usage"]["reasoning_tokens"] for r in rows)
    elapsed = summary._dur_sec(result["agent_execution"])
    if expected:
        assert (agent, reward, *sub, len(rows), stats["n_input_tokens"], stats["n_cache_tokens"],
                stats["n_output_tokens"], reasoning, elapsed) == tuple(expected[k] for k in (
                    "agent", "reward", "subPassed", "subTotal", "proxyRequests", "nInputTokens",
                    "nCacheTokens", "nOutputTokens", "nReasoningTokensProxy", "execSec")), directory
        assert expected["usageComplete"] and not expected["isTimeout"]
    actions, n = tools(directory / "agent", agent)
    if directory.name.startswith("risk-scorer-replay__"):
        packet = ROOT / "evals/datasets/terminal-bench-cpu-only/risk-scorer-replay/environment/app/data/incidents/parity-2026-10"
        actions["sourceMismatches"] = check_sources(packet, directory / "artifacts/app/output")
    assert n == len(rows), directory
    return dict(task=directory.name.split("__")[0], trial=directory.name.split("__")[1],
                round=expected["round"] if expected else None, agent=agent, reward=reward, sub=sub,
                elapsed=elapsed, requests=n, first=responses[0].prompt, last=responses[-1].prompt,
                peak=max(r.prompt for r in responses), total=stats["n_input_tokens"],
                uncached=stats["n_input_tokens"] - stats["n_cache_tokens"], output=stats["n_output_tokens"],
                reasoning=reasoning, finish=rows[-1]["finish_reasons"], toolCounts=sorted({r["tool_count"] for r in rows}),
                **actions)


def main():
    if not __debug__:
        raise RuntimeError("Evidence checks require Python assertions")
    batch = ROOT / "evals/runs/harbor-retest" / BATCH
    index = load(REPORTS / f"2026-12-28_{BATCH}_r1r2-summary/r1r2.json")["trials"]
    dev = [t for t in index if t["split"] == "dev"]
    assert len(dev) == 36 and {t["task"] for t in dev} == DEV
    rows = [measure(batch / "jobs" / t["job"] / t["trialDir"], batch / (t["job"] + ".proxy.jsonl"),
                    ROOT / t["archiveRef"] if t["archiveRef"] else None, t) for t in dev]
    assert len({(r["task"], r["round"], r["agent"]) for r in rows}) == len(rows)
    pp = load(PP / "proxy-reconcile.json")
    other = [measure(ROOT / pp["job_dir"] / t["trial_dir"], ROOT / pp["proxy_log"], PP) for t in pp["trials"]]
    print(json.dumps({"dev": rows, "productionPlanning": other}, indent=2))


if __name__ == "__main__":
    main()
