/**
 * Static, browsable report for a protocol run: one index page and one page per question.
 *
 * Plain HTML files with no external assets, so the report opens from disk or any static host. Every page is
 * generated from the run directory (and, for a run that reuses another run's store or answers, that run's
 * directory beside it); the index embeds the result of `verifyRun` so a reader sees which checks passed.
 */

import { mkdirSync, writeFileSync } from "fs"
import { join } from "path"
import type { ScoreRow, Trace } from "../types/protocol"
import { openRun, safeName } from "./files"
import { pyFormatFixed, pyItems, pyJsonDumps, pySlice, pyStr, pyStrip } from "./pycompat"
import { verifyRun } from "./verify"

const CSS = `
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
`

/** Python's html.escape(str(value)); None is the empty string. */
function e(value: unknown): string {
  if (value === null || value === undefined) return ""
  return pyStr(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function j(value: unknown): string {
  return e(pyJsonDumps(value, { ensureAscii: false, indent: 2 }))
}

function page(title: string, body: string): string {
  return (
    `<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>` +
    `<title>${e(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`
  )
}

/** Scores print with up to four decimals; anything else as text. */
function fmt(score: unknown): string {
  if (typeof score === "number" && !Number.isInteger(score))
    return pyRStripZeros(pyFormatFixed(score, 4))
  return e(score)
}

function fmtFloat(score: number): string {
  return pyRStripZeros(pyFormatFixed(score, 4))
}

function pyRStripZeros(s: string): string {
  return s.replace(/0+$/, "").replace(/\.$/, "")
}

function scoreClass(score: number): string {
  return score >= 0.999 ? "ok" : score <= 0.001 ? "bad" : "mid"
}

/**
 * The prompt of a judge request as a list of messages: `messages` for chat completions, `input` for the
 * Responses API (a string, or a list of messages).
 */
function promptMessages(request: Record<string, any>): { role?: string; content: unknown }[] {
  if ("messages" in request) return request.messages
  const prompt = request.input
  if (typeof prompt === "string") return [{ role: "user", content: prompt }]
  return (prompt ?? []).filter(
    (m: unknown) =>
      m !== null && typeof m === "object" && !Array.isArray(m) && "content" in (m as object)
  )
}

function flatten(results: Record<string, unknown>, prefix = ""): [string, unknown][] {
  const rows: [string, unknown][] = []
  for (const [key, value] of pyItems(results)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      rows.push(...flatten(value as Record<string, unknown>, `${prefix}${key} / `))
    } else if (value === null || ["number", "string", "boolean"].includes(typeof value)) {
      rows.push([prefix + key, value])
    }
  }
  return rows
}

function questionPage(t: Trace, ledgerNote: string, providerName?: string): string {
  const judge = t.judge ?? {}
  const score = judge.score ?? 0
  const parts = [
    "<p><a href='../index.html'>&larr; all questions</a></p>",
    `<h1>${e(t.qid)}</h1><p><span class='tag'>${e(t.qtype)}</span><span class='tag'>namespace ${e(t.namespace)}</span>` +
      (t.question_date ? `<span class='tag'>question date ${e(t.question_date)}</span>` : "") +
      "</p>",
    `<div class='panel'><h3>Question</h3><div>${e(t.question)}</div><h3>Reference answer</h3><pre>${j(t.gold)}</pre>` +
      `<h3>Score</h3><div class='big ${scoreClass(score)}'>${fmtFloat(Number(score))}</div>` +
      `<div class='muted'>judge label: ${e(judge.label)}</div></div>`,
  ]
  if (t.restarts) {
    parts.push(
      `<div class='panel warn'>This question was restarted ${e(t.restarts)} time(s) after an interrupted process.</div>`
    )
  }
  const search = t.search ?? {}
  if (providerName) {
    parts.push(`<h2>1. Search request sent to ${e(providerName)}</h2>`)
    parts.push(
      `<p class='muted'>container ${e(t.namespace)}</p><pre>${j(search.request ?? null)}</pre>`
    )
  } else {
    parts.push("<h2>1. Search request sent to Supermemory</h2>")
    parts.push(
      `<p class='muted'>POST /ns/${e(t.namespace)}/search &middot; ledger record ${e("ledger_seq" in search ? search.ledger_seq : search.attempt_seqs)}` +
        ` &middot; ${e(search.latency_ms)} ms</p><pre>${j(search.request ?? null)}</pre>`
    )
  }
  if (search.reference_date) {
    const ref = search.reference_date
    parts.push(
      `<p class='muted'>Request header <code>${e(ref.header)}: ${e(ref.value)}</code> ` +
        `(${e(ref.source)}). This header is not in Supermemory's public API reference; ` +
        "it is listed under this run's deviations.</p>"
    )
  }
  if ("error" in search)
    parts.push(
      `<div class='panel warn'>Search failed after retries: ${e(search.error)}. Scored 0.</div>`
    )
  const results: any[] = (search.response ?? {}).results || []
  parts.push(
    `<h2>2. What ${providerName ? e(providerName) : "Supermemory"} returned (${results.length} results)</h2><div class='wrap'><table><tr><th>#</th><th>Kind</th>` +
      "<th class='num'>Similarity</th><th>Text</th></tr>"
  )
  results.forEach((r, i) => {
    const kind = typeof r.memory === "string" ? "memory" : providerName ? "result" : "chunk"
    const metadata = r.metadata && Object.keys(r.metadata).length ? r.metadata : {}
    const sim = providerName ? (r.similarity ?? r.score) : r.similarity
    const text = providerName
      ? r.memory || r.chunk || r.content || r.text || pyJsonDumps(r, { ensureAscii: false })
      : r.memory || r.chunk
    parts.push(
      `<tr><td class='num'>${i + 1}</td><td>${kind}</td><td class='num'>${e(sim)}</td>` +
        `<td>${e(text)}<div class='muted'>${e(pyJsonDumps(metadata, { ensureAscii: false }))}</div></td></tr>`
    )
  })
  parts.push(
    "</table></div><details><summary>Raw response body</summary><pre>" +
      j(search.response ?? null) +
      "</pre></details>"
  )
  if ("answer" in t) {
    const a = t.answer
    parts.push("<h2>3. Reader call</h2>")
    parts.push(
      `<p class='muted'>requested model ${e(a.request.model)} &middot; served model ${e(a.served_model)} &middot; ` +
        `finish ${e(a.finish_reason)} &middot; usage ${e(pyJsonDumps(a.usage ?? null))} &middot; ledger record ${e(a.ledger_seq)}</p>`
    )
    const params = Object.fromEntries(
      Object.entries(a.request).filter(([k]) => k !== "messages" && k !== "system")
    )
    parts.push(`<h3>Parameters</h3><pre>${j(params)}</pre>`)
    if (a.request.system) parts.push(`<h3>system</h3><pre>${e(a.request.system)}</pre>`)
    for (const m of a.request.messages ?? []) {
      const content =
        typeof m.content === "string"
          ? m.content
          : pyJsonDumps(m.content, { ensureAscii: false, indent: 2 })
      parts.push(`<h3>${e(m.role)}</h3><pre>${e(content)}</pre>`)
    }
    parts.push(`<h3>Reader response</h3><pre>${e(a.response_text)}</pre>`)
    if ((t.hypothesis ?? null) !== pyStrip(a.response_text || "")) {
      parts.push(`<h3>Answer passed to scoring</h3><pre>${e(t.hypothesis)}</pre>`)
    }
  }
  parts.push("<h2>4. Scoring</h2>")
  const calls: any[] = judge.calls || []
  if (!calls.length)
    parts.push(
      "<p class='muted'>Scored by the benchmark's deterministic official metric; no judge model call.</p>"
    )
  calls.forEach((c, idx) => {
    const params = Object.fromEntries(
      Object.entries(c.request).filter(([k]) => k !== "messages" && k !== "input")
    )
    parts.push(
      `<h3>Judge call ${idx + 1} &middot; served model ${e(c.served_model)} &middot; ledger record ${e(c.ledger_seq)}</h3>` +
        `<pre>${j(params)}</pre>`
    )
    for (const m of promptMessages(c.request)) {
      parts.push(
        `<pre>${e(typeof m.content === "string" ? m.content : pyJsonDumps(m.content))}</pre>`
      )
    }
    parts.push(`<h3>Judge response</h3><pre>${e(c.response_text)}</pre>`)
  })
  if (judge.detail && Object.keys(judge.detail).length) {
    parts.push(
      `<details open><summary>Scoring detail</summary><pre>${j(judge.detail)}</pre></details>`
    )
  }
  parts.push(`<p class='muted'>${e(ledgerNote)}</p>`)
  return page(`${t.qid} · trace`, parts.join(""))
}

/** Writes report/index.html and report/q/<question>.html into the run directory; returns the index path. */
export function buildReport(
  runDir: string,
  aggregate?: (rows: ScoreRow[]) => Record<string, unknown>,
  rowExtras?: (trace: Trace) => Record<string, unknown>
): string {
  const out = join(runDir, "report")
  mkdirSync(join(out, "q"), { recursive: true })
  const run = openRun(runDir)
  const manifest = run.manifest()
  const plan = run.plan()
  const scores = run.scores()
  const verification = verifyRun(runDir, aggregate, rowExtras)
  const ledgerNote =
    "Ledger record numbers refer to lines of ledger.jsonl in the run directory" +
    (manifest.answers ? ` (search and reader calls: run ${manifest.answers.answers_from})` : "") +
    "."

  const providerName = manifest.supermemory_api
    ? undefined
    : String(manifest.memory_provider ?? "provider")
  const rows: { id: string; f: string; t: string; s: number; q: string }[] = []
  for (const pq of plan.questions) {
    const t = run.trace(pq.qid)!
    writeFileSync(
      join(out, "q", `${safeName(pq.qid)}.html`),
      questionPage(t, ledgerNote, providerName),
      "utf8"
    )
    rows.push({
      id: t.qid,
      f: safeName(t.qid),
      t: t.qtype,
      s: t.judge.score,
      q: pySlice(t.question, 0, 160),
    })
  }

  const head = scores.results.headline
  const headline = head ? (scores.results[head] ?? null) : null
  const mc = manifest.model_choices
  const providerSummary = manifest.supermemory_api
    ? `Supermemory Cloud (${e(manifest.supermemory_api.base_url)}), ${e(manifest.supermemory_api.surface)}. `
    : `Provider ${e(providerName)}. `
  const b = [
    `<h1>${e(manifest.benchmark)} &middot; run ${e(manifest.run_id)}</h1>`,
    `<p class='muted'>${providerSummary}` +
      `Created ${e(manifest.created_at)}; scored ${e(scores.scored_at)}.</p>`,
  ]
  if (manifest.is_subset) {
    b.push(
      "<div class='panel warn'><b>Partial run.</b> Only a subset of the benchmark was run; this is not a benchmark result.</div>"
    )
  }
  b.push("<div class='grid'>")
  if (headline !== null)
    b.push(
      `<div class='panel'><div class='muted'>${e(head)}</div><div class='big'>${fmtFloat(Number(headline))}</div></div>`
    )
  b.push(
    `<div class='panel'><div class='muted'>questions scored</div><div class='big'>${scores.n_questions}</div>` +
      `<div class='muted'>of ${plan.n_questions} planned</div></div>`
  )
  b.push(
    `<div class='panel'><div class='muted'>search failures scored 0</div><div class='big'>${scores.n_failed_search_scored_zero}</div></div>`
  )
  b.push(
    `<div class='panel'><div class='muted'>questions restarted</div><div class='big'>${scores.n_questions_restarted}</div></div></div>`
  )

  b.push("<h2>Results (official aggregation)</h2><div class='wrap'><table>")
  for (const [key, value] of flatten(scores.results))
    b.push(`<tr><td>${e(key)}</td><td class='num'>${fmt(value)}</td></tr>`)
  b.push("</table></div>")
  if (scores.results_excluding_dev_units) {
    const heldOut = scores.results_excluding_dev_units
    const devUnits: string[] = heldOut.dev_unit_keys || []
    const devQuestions: string[] = heldOut.dev_question_ids || []
    const used = [
      devUnits.join(", "),
      devQuestions.length ? `${devQuestions.length} named questions` : "",
    ]
      .filter(Boolean)
      .join("; ")
    b.push(
      `<h3>Excluding what was used to choose settings (${e(used)}; ${heldOut.n_questions} questions left)</h3><div class='wrap'><table>`
    )
    for (const [key, value] of flatten(heldOut.results))
      b.push(`<tr><td>${e(key)}</td><td class='num'>${fmt(value)}</td></tr>`)
    b.push("</table></div>")
  }

  b.push("<h2>Deviations from the official protocol</h2>")
  const devs: string[] = scores.deviations_from_official_protocol
  b.push(
    "<div class='panel'>" +
      (devs.length ? "<ul>" + devs.map((d) => `<li>${e(d)}</li>`).join("") + "</ul>" : "None.") +
      "</div>"
  )

  const judgeLine = !mc.judge.model_override
    ? "Official judge model, prompt and parameters."
    : "Overridden to " +
      e(mc.judge.model_override) +
      ". <b>Why:</b> " +
      e(mc.judge.override_rationale)
  b.push(
    "<h2>Models</h2><div class='panel'>" +
      `<h3>Answering model (free choice under this benchmark's protocol)</h3><div>${e(mc.reader.model)} via ${e(mc.reader.provider)}` +
      ` &middot; parameters ${e(pyJsonDumps(mc.reader.params ?? {}))}</div><div><b>Why:</b> ${e(mc.reader.rationale)}</div>` +
      `<h3>Judge</h3><div>${judgeLine}</div></div>`
  )

  b.push(
    "<h2>Verification</h2><p class='muted'>Recomputed from the files in this run directory by <code>protocol verify</code>.</p><div class='panel'>"
  )
  for (const c of verification.checks) {
    const mark = c.ok ? "<span class='ok'>pass</span>" : "<span class='bad'>FAIL</span>"
    b.push(
      `<div>${mark} &nbsp;${e(c.check)}` +
        (c.detail && !c.ok ? ` <span class='muted'>(${e(c.detail)})</span>` : "") +
        "</div>"
    )
  }
  b.push(
    `</div><p class='muted'>Ledger: ${scores.ledger.records} records, head ${e(scores.ledger.head)}.</p>`
  )

  b.push(
    "<h2>Configuration and provenance</h2><details><summary>Run configuration (hash " +
      `${e(String(manifest.config_sha256).slice(0, 16))}…)</summary><pre>${j(manifest.config)}</pre></details>` +
      `<details><summary>Dataset and official-script pins</summary><pre>${j(manifest.provenance)}</pre></details>` +
      `<details><summary>Code version</summary><pre>${j(manifest.code)}</pre></details>`
  )

  const types = [...new Set(rows.map((r) => r.t))].sort()
  b.push(
    "<h2>Every question</h2><p><input id='f' placeholder='filter text or id' size='28'> <select id='ty'><option value=''>all types</option>" +
      types.map((t) => `<option>${e(t)}</option>`).join("") +
      "</select> <select id='sc'><option value=''>all scores</option><option value='1'>full credit</option>" +
      "<option value='p'>partial</option><option value='0'>no credit</option></select> <span id='n' class='muted'></span></p>" +
      "<div class='wrap'><table id='tb'><thead><tr><th>Question id</th><th>Type</th><th class='num'>Score</th><th>Question</th></tr></thead><tbody></tbody></table></div>"
  )
  const data = pyJsonDumps(rows, { ensureAscii: false }).replaceAll("</", "<\\/")
  b.push(
    "<script>const R=" +
      data +
      ";const tb=document.querySelector('#tb tbody');" +
      "function esc(s){return String(s).replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]))}" +
      "function draw(){const f=document.getElementById('f').value.toLowerCase(),ty=document.getElementById('ty').value,sc=document.getElementById('sc').value;" +
      "const rows=R.filter(r=>(!f||r.id.toLowerCase().includes(f)||r.q.toLowerCase().includes(f))&&(!ty||r.t===ty)&&(!sc||(sc==='1'&&r.s>=0.999)||(sc==='0'&&r.s<=0.001)||(sc==='p'&&r.s>0.001&&r.s<0.999)));" +
      "tb.innerHTML=rows.map(r=>`<tr><td><a href=\"q/${esc(r.f)}.html\">${esc(r.id)}</a></td><td>${esc(r.t)}</td><td class=\"num ${r.s>=0.999?'ok':r.s<=0.001?'bad':'mid'}\">${(+r.s).toFixed(3).replace(/\\.?0+$/,'')}</td><td>${esc(r.q)}</td></tr>`).join('');" +
      "document.getElementById('n').textContent=rows.length+' of '+R.length}" +
      "['f','ty','sc'].forEach(i=>document.getElementById(i).addEventListener('input',draw));draw();</script>"
  )
  const index = join(out, "index.html")
  writeFileSync(index, page(`${manifest.benchmark} · ${manifest.run_id}`, b.join("")), "utf8")
  return index
}
