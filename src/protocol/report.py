"""Static, browsable report for a run: one index page and one page per question.

Plain HTML files with no external assets, so the report opens from disk or any
static host. Every page is generated from the run directory (and, for a run that
reuses another run's store or answers, that run's directory beside it); the
index embeds the result of `verify_run` so a reader sees which checks passed.
"""

from __future__ import annotations

import html
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .pipeline import safe_name as _safe
from .verify import verify_run

CSS = """
:root{--bg:#fbfbfa;--panel:#fff;--ink:#1c1d1f;--muted:#666b73;--line:#e3e4e6;--ok:#17714a;--bad:#b3261e;--mid:#8a5a00;--code:#f4f4f2;--accent:#2b59c3}
@media (prefers-color-scheme:dark){:root{--bg:#141516;--panel:#1c1d1f;--ink:#e9e9ea;--muted:#9a9fa6;--line:#2e3033;--ok:#5fca94;--bad:#ff8a80;--mid:#e6b450;--code:#232527;--accent:#8fb0ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
main{max-width:1080px;margin:0 auto;padding:28px 16px 80px}h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:34px 0 10px}h3{font-size:14px;margin:18px 0 6px;color:var(--muted);font-weight:600}
a{color:var(--accent)}.muted{color:var(--muted)}.panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:10px 0}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}pre{background:var(--code);border:1px solid var(--line);border-radius:6px;padding:10px 12px;overflow:auto;white-space:pre-wrap;word-break:break-word;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;margin:6px 0;max-height:560px}
.ok{color:var(--ok)}.bad{color:var(--bad)}.mid{color:var(--mid)}.tag{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:1px 9px;font-size:12px;color:var(--muted);margin-right:6px}
.big{font-size:30px;font-weight:650;font-variant-numeric:tabular-nums}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.wrap{overflow-x:auto}input,select{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--ink)}
details>summary{cursor:pointer;color:var(--muted)}.warn{border-color:var(--mid)}
"""


def e(value: Any) -> str:
    return html.escape("" if value is None else str(value))


def j(value: Any) -> str:
    return e(json.dumps(value, ensure_ascii=False, indent=2))


def _page(title: str, body: str) -> str:
    return (f"<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
            f"<title>{e(title)}</title><style>{CSS}</style></head><body><main>{body}</main></body></html>")


def _fmt(score: Any) -> str:
    return f"{score:.4f}".rstrip("0").rstrip(".") if isinstance(score, float) else e(score)


def _score_class(score: float) -> str:
    return "ok" if score >= 0.999 else ("bad" if score <= 0.001 else "mid")


def _read(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _prompt_messages(request: dict) -> list[dict]:
    """The prompt of a judge request as a list of messages: `messages` for chat completions, `input` for the
    Responses API (a string, or a list of messages)."""
    if "messages" in request:
        return request["messages"]
    prompt = request.get("input")
    if isinstance(prompt, str):
        return [{"role": "user", "content": prompt}]
    return [m for m in prompt or [] if isinstance(m, dict) and "content" in m]


def _flatten(results: dict, prefix: str = "") -> list[tuple[str, Any]]:
    rows = []
    for key, value in results.items():
        if isinstance(value, dict):
            rows += _flatten(value, f"{prefix}{key} / ")
        elif isinstance(value, (int, float, str)) or value is None:
            rows.append((prefix + key, value))
    return rows


def _question_page(t: dict, ledger_note: str, provider: str = "supermemory") -> str:
    judge = t.get("judge", {})
    score = judge.get("score", 0.0)
    parts = [
        "<p><a href='../index.html'>&larr; all questions</a></p>",
        f"<h1>{e(t['qid'])}</h1><p><span class='tag'>{e(t['qtype'])}</span><span class='tag'>namespace {e(t['namespace'])}</span>"
        + (f"<span class='tag'>question date {e(t['question_date'])}</span>" if t.get("question_date") else "") + "</p>",
        f"<div class='panel'><h3>Question</h3><div>{e(t['question'])}</div><h3>Reference answer</h3><pre>{j(t['gold'])}</pre>"
        f"<h3>Score</h3><div class='big {_score_class(score)}'>{_fmt(float(score))}</div>"
        f"<div class='muted'>judge label: {e(judge.get('label'))}</div></div>",
    ]
    if t.get("restarts"):
        parts.append(f"<div class='panel warn'>This question was restarted {e(t['restarts'])} time(s) after an interrupted process.</div>")
    search = t.get("search", {})
    provider_name = "MemOS" if provider == "memos" else "Supermemory"
    route = "/search/memory" if provider == "memos" else f"/ns/{t['namespace']}/search"
    parts.append(f"<h2>1. Search request sent to {provider_name}</h2>")
    parts.append(f"<p class='muted'>POST {e(route)} &middot; ledger record {e(search.get('ledger_seq', search.get('attempt_seqs')))}"
                 f" &middot; {e(search.get('latency_ms'))} ms</p><pre>{j(search.get('request'))}</pre>")
    if search.get("reference_date"):
        ref = search["reference_date"]
        parts.append(f"<p class='muted'>Request header <code>{e(ref['header'])}: {e(ref['value'])}</code> "
                     f"({e(ref['source'])}). This header is not in Supermemory's public API reference; "
                     "it is listed under this run's deviations.</p>")
    if "error" in search:
        parts.append(f"<div class='panel warn'>Search failed after retries: {e(search['error'])}. Scored 0.</div>")
    results = ((search.get("response") or {}).get("results")) or []
    if provider == "memos":
        from .memos import search_results
        results = search_results(search.get("response") or {})
    parts.append(f"<h2>2. What {provider_name} returned ({len(results)} results)</h2><div class='wrap'><table><tr><th>#</th><th>Kind</th>"
                 "<th class='num'>Similarity</th><th>Text</th></tr>")
    for i, r in enumerate(results, 1):
        kind = "memory" if isinstance(r.get("memory"), str) else "chunk"
        parts.append(f"<tr><td class='num'>{i}</td><td>{kind}</td><td class='num'>{e(r.get('similarity'))}</td>"
                     f"<td>{e(r.get('memory') or r.get('chunk'))}<div class='muted'>{e(json.dumps(r.get('metadata') or {}, ensure_ascii=False))}</div></td></tr>")
    parts.append("</table></div><details><summary>Raw response body</summary><pre>" + j(search.get("response")) + "</pre></details>")
    if "answer" in t:
        a = t["answer"]
        parts.append("<h2>3. Reader call</h2>")
        parts.append(f"<p class='muted'>requested model {e(a['request'].get('model'))} &middot; served model {e(a.get('served_model'))} &middot; "
                     f"finish {e(a.get('finish_reason'))} &middot; usage {e(json.dumps(a.get('usage')))} &middot; ledger record {e(a.get('ledger_seq'))}</p>")
        params = {k: v for k, v in a["request"].items() if k not in ("messages", "system")}
        parts.append(f"<h3>Parameters</h3><pre>{j(params)}</pre>")
        if a["request"].get("system"):
            parts.append(f"<h3>system</h3><pre>{e(a['request']['system'])}</pre>")
        for m in a["request"].get("messages", []):
            content = m["content"] if isinstance(m["content"], str) else json.dumps(m["content"], ensure_ascii=False, indent=2)
            parts.append(f"<h3>{e(m['role'])}</h3><pre>{e(content)}</pre>")
        parts.append(f"<h3>Reader response</h3><pre>{e(a.get('response_text'))}</pre>")
        if t.get("hypothesis") != (a.get("response_text") or "").strip():
            parts.append(f"<h3>Answer passed to scoring</h3><pre>{e(t.get('hypothesis'))}</pre>")
    parts.append("<h2>4. Scoring</h2>")
    calls = judge.get("calls") or []
    if not calls:
        parts.append("<p class='muted'>Scored by the benchmark's deterministic official metric; no judge model call.</p>")
    for n, c in enumerate(calls, 1):
        params = {k: v for k, v in c["request"].items() if k not in ("messages", "input")}
        parts.append(f"<h3>Judge call {n} &middot; served model {e(c.get('served_model'))} &middot; ledger record {e(c.get('ledger_seq'))}</h3>"
                     f"<pre>{j(params)}</pre>")
        for m in _prompt_messages(c["request"]):
            parts.append(f"<pre>{e(m['content'] if isinstance(m['content'], str) else json.dumps(m['content']))}</pre>")
        parts.append(f"<h3>Judge response</h3><pre>{e(c.get('response_text'))}</pre>")
    if judge.get("detail"):
        parts.append(f"<details open><summary>Scoring detail</summary><pre>{j(judge['detail'])}</pre></details>")
    parts.append(f"<p class='muted'>{e(ledger_note)}</p>")
    return _page(f"{t['qid']} · trace", "".join(parts))


def build_report(run_dir: Path, aggregate: Callable[[list[dict]], dict] | None = None,
                 row_extras: Callable[[dict], dict] | None = None) -> Path:
    run_dir = Path(run_dir)
    out = run_dir / "report"
    (out / "q").mkdir(parents=True, exist_ok=True)
    manifest = _read(run_dir / "manifest.json")
    api = manifest.get("memory_api") or {"provider": "supermemory", **manifest["supermemory_api"]}
    provider_name = "MemOS" if api["provider"] == "memos" else "Supermemory"
    plan = _read(run_dir / "plan.json")
    scores = _read(run_dir / "scores.json")
    verification = verify_run(run_dir, aggregate, row_extras)
    ledger_note = ("Ledger record numbers refer to lines of ledger.jsonl in the run directory"
                   + (f" (search and reader calls: run {manifest['answers']['answers_from']})" if manifest.get("answers") else "") + ".")

    rows = []
    for pq in plan["questions"]:
        t = _read(run_dir / "questions" / f"{_safe(pq['qid'])}.json")
        (out / "q" / f"{_safe(pq['qid'])}.html").write_text(_question_page(t, ledger_note, api["provider"]), encoding="utf-8")
        rows.append({"id": t["qid"], "f": _safe(t["qid"]), "t": t["qtype"], "s": t["judge"]["score"], "q": t["question"][:160]})

    head = scores["results"].get("headline")
    headline = scores["results"].get(head) if head else None
    mc = manifest["model_choices"]
    b = [f"<h1>{e(manifest['benchmark'])} &middot; run {e(manifest['run_id'])}</h1>",
         f"<p class='muted'>{provider_name} Cloud ({e(api['base_url'])}), {e(api['surface'])}. "
         f"Created {e(manifest['created_at'])}; scored {e(scores['scored_at'])}.</p>"]
    if manifest["is_subset"]:
        b.append("<div class='panel warn'><b>Partial run.</b> Only a subset of the benchmark was run; this is not a benchmark result.</div>")
    b.append("<div class='grid'>")
    if headline is not None:
        b.append(f"<div class='panel'><div class='muted'>{e(head)}</div><div class='big'>{_fmt(float(headline))}</div></div>")
    b.append(f"<div class='panel'><div class='muted'>questions scored</div><div class='big'>{scores['n_questions']}</div>"
             f"<div class='muted'>of {plan['n_questions']} planned</div></div>")
    if scores.get("n_failed_search_scored_zero"):
        b.append(f"<div class='panel warn'><div class='muted'>Legacy search failures scored 0</div><div class='big'>{scores['n_failed_search_scored_zero']}</div></div>")
    b.append(f"<div class='panel'><div class='muted'>questions restarted</div><div class='big'>{scores['n_questions_restarted']}</div></div></div>")

    b.append("<h2>Results (official aggregation)</h2><div class='wrap'><table>")
    for key, value in _flatten(scores["results"]):
        b.append(f"<tr><td>{e(key)}</td><td class='num'>{_fmt(value)}</td></tr>")
    b.append("</table></div>")
    if scores.get("results_excluding_dev_units"):
        held_out = scores["results_excluding_dev_units"]
        dev_units, dev_questions = held_out.get("dev_unit_keys") or [], held_out.get("dev_question_ids") or []
        used = "; ".join(filter(None, [", ".join(dev_units), f"{len(dev_questions)} named questions" if dev_questions else ""]))
        b.append(f"<h3>Excluding what was used to choose settings ({e(used)}; {held_out['n_questions']} questions left)</h3><div class='wrap'><table>")
        for key, value in _flatten(held_out["results"]):
            b.append(f"<tr><td>{e(key)}</td><td class='num'>{_fmt(value)}</td></tr>")
        b.append("</table></div>")

    b.append("<h2>Deviations from the official protocol</h2>")
    devs = scores["deviations_from_official_protocol"]
    b.append("<div class='panel'>" + ("<ul>" + "".join(f"<li>{e(d)}</li>" for d in devs) + "</ul>" if devs else "None.") + "</div>")

    b.append("<h2>Models</h2><div class='panel'>"
             f"<h3>Answering model (free choice under this benchmark's protocol)</h3><div>{e(mc['reader']['model'])} via {e(mc['reader']['provider'])}"
             f" &middot; parameters {e(json.dumps(mc['reader'].get('params', {})))}</div><div><b>Why:</b> {e(mc['reader']['rationale'])}</div>"
             f"<h3>Judge</h3><div>{'Official judge model, prompt and parameters.' if not mc['judge'].get('model_override') else 'Overridden to ' + e(mc['judge']['model_override']) + '. <b>Why:</b> ' + e(mc['judge'].get('override_rationale'))}</div></div>")

    b.append("<h2>Verification</h2><p class='muted'>Recomputed from the files in this run directory by <code>protocol verify</code>.</p><div class='panel'>")
    for c in verification["checks"]:
        mark = "<span class='ok'>pass</span>" if c["ok"] else "<span class='bad'>FAIL</span>"
        b.append(f"<div>{mark} &nbsp;{e(c['check'])}" + (f" <span class='muted'>({e(c['detail'])})</span>" if c["detail"] and not c["ok"] else "") + "</div>")
    b.append(f"</div><p class='muted'>Ledger: {scores['ledger']['records']} records, head {e(scores['ledger']['head'])}.</p>")

    b.append("<h2>Configuration and provenance</h2><details><summary>Run configuration (hash "
             f"{e(manifest['config_sha256'][:16])}…)</summary><pre>{j(manifest['config'])}</pre></details>"
             f"<details><summary>Dataset and official-script pins</summary><pre>{j(manifest['provenance'])}</pre></details>"
             f"<details><summary>Code version</summary><pre>{j(manifest['code'])}</pre></details>")

    types = sorted({r["t"] for r in rows})
    b.append("<h2>Every question</h2><p><input id='f' placeholder='filter text or id' size='28'> <select id='ty'><option value=''>all types</option>"
             + "".join(f"<option>{e(t)}</option>" for t in types)
             + "</select> <select id='sc'><option value=''>all scores</option><option value='1'>full credit</option>"
               "<option value='p'>partial</option><option value='0'>no credit</option></select> <span id='n' class='muted'></span></p>"
               "<div class='wrap'><table id='tb'><thead><tr><th>Question id</th><th>Type</th><th class='num'>Score</th><th>Question</th></tr></thead><tbody></tbody></table></div>")
    data = json.dumps(rows, ensure_ascii=False).replace("</", "<\\/")
    b.append("<script>const R=" + data + ";const tb=document.querySelector('#tb tbody');"
             "function esc(s){return String(s).replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]))}"
             "function draw(){const f=document.getElementById('f').value.toLowerCase(),ty=document.getElementById('ty').value,sc=document.getElementById('sc').value;"
             "const rows=R.filter(r=>(!f||r.id.toLowerCase().includes(f)||r.q.toLowerCase().includes(f))&&(!ty||r.t===ty)&&(!sc||(sc==='1'&&r.s>=0.999)||(sc==='0'&&r.s<=0.001)||(sc==='p'&&r.s>0.001&&r.s<0.999)));"
             "tb.innerHTML=rows.map(r=>`<tr><td><a href=\"q/${esc(r.f)}.html\">${esc(r.id)}</a></td><td>${esc(r.t)}</td><td class=\"num ${r.s>=0.999?'ok':r.s<=0.001?'bad':'mid'}\">${(+r.s).toFixed(3).replace(/\\.?0+$/,'')}</td><td>${esc(r.q)}</td></tr>`).join('');"
             "document.getElementById('n').textContent=rows.length+' of '+R.length}"
             "['f','ty','sc'].forEach(i=>document.getElementById(i).addEventListener('input',draw));draw();</script>")
    index = out / "index.html"
    index.write_text(_page(f"{manifest['benchmark']} · {manifest['run_id']}", "".join(b)), encoding="utf-8")
    return index
