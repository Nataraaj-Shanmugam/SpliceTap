/**
 * SpliceTap: reports as one HTML file that opens anywhere, offline (features
 * 23 and 27; UMD, pure). No scripts in it, and it asks no server for anything.
 *
 *   bug(report)  -> html      bugText(report) -> Markdown      check(report) -> html
 *
 * What comes in has been through the screen for private data already.
 */
(function (global) {
    'use strict';

    const BODY_MAX = 100 * 1024;
    const esc = (v) => String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#101828;--soft:#55627a;--line:#cfd8e6;--card:#f4f8fe;--bad:#b91c1c;--ok:#166534;--link:#1e63f5}
@media (prefers-color-scheme:dark){:root{--bg:#0b1018;--fg:#e7eefb;--soft:#a3b1c8;--line:#334155;--card:#111a27;--bad:#fca5a5;--ok:#4ade80;--link:#5b9bff}}
*{box-sizing:border-box}body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg);margin:0 auto;padding:20px;max-width:1200px;overflow-wrap:anywhere}
h1{font-size:1.5rem;margin:0 0 4px}h2{font-size:1.15rem;margin:28px 0 8px}h3{font-size:1rem;margin:14px 0 6px}.soft{color:var(--soft)}.bad{color:var(--bad)}.ok{color:var(--ok)}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin:8px 0}img{max-width:100%;border:1px solid var(--line);border-radius:6px}
table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid var(--line)}.scroll{overflow-x:auto}
pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px;font:13px/1.45 ui-monospace,Consolas,monospace;margin:6px 0}code{font:13px ui-monospace,Consolas,monospace}
summary{cursor:pointer;padding:4px 0}a.get{display:inline-block;background:#1e63f5;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none}a{color:var(--link)}
.grid img{width:220px}.word{font-weight:700}@media print{details{display:block}}`;
    const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${esc(title)}</title><style>${CSS}</style></head><body>
${body}
</body></html>
`;
    const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
    const cut = (text) => (text.length > BODY_MAX ? text.slice(0, BODY_MAX) + `\n… ${text.length - BODY_MAX} more characters` : text);
    const pretty = (text) => { try { return JSON.stringify(JSON.parse(text), null, 2); } catch (e) { return text; } };
    const base64 = (text) => { const bytes = new TextEncoder().encode(text); let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return global.btoa(s); };
    const when = (at) => new Date(at).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');

    /** "3 answers on this page were not real." The first line, when it is true. */
    function realLine(calls) {
        const n = calls.filter((c) => c.changed).length;
        return n === 0 ? '' : `${plural(n, 'answer')} on this page ${n === 1 ? 'was' : 'were'} not real.`;
    }
    const stateOf = (c) => (c.failed ? c.failed : c.kind === 'socket' ? 'connection' : String(c.status || ''));
    const headersOf = (h) => Object.entries(h || {}).map(([k, v]) => `${k}: ${v}`).join('\n');

    /**
     * report: { title, steps, expected, actual, picture, at, page: { url, title },
     *   about: [[name, value]], calls: [{ id, method, url, status, failed, ms, at,
     *   changed, by, headers, body, headers2, text, note }], suspect, errors,
     *   watches: [{ name, state, lines }], missing: [sentence], file: { name, text }, app }
     */
    function ordered(r) {
        const first = r.calls.filter((c) => c.id === r.suspect);
        return first.concat(r.calls.filter((c) => c.id !== r.suspect));
    }
    function call(c, suspect) {
        const part = (title, text) => (text ? `<h3>${title}</h3><pre>${esc(cut(text))}</pre>` : '');
        return `<details${suspect ? ' open' : ''}><summary><code>${esc(c.method)} ${esc(c.url)}</code> <span class="${c.failed || c.status >= 400 ? 'bad' : ''}">${esc(stateOf(c))}</span> <span class="soft">${c.ms === undefined ? '' : `${Math.round(c.ms)} ms`}${c.changed ? `, not real: changed by SpliceTap${c.by ? `, "${esc(c.by)}"` : ''}` : ''}</span></summary>
${part('Request headers', headersOf(c.headers))}${part('Sent', c.body ? pretty(c.body) : '')}${part('Answer headers', headersOf(c.headers2))}${part('Answer', c.text ? pretty(c.text) : '')}${c.note ? `<p class="soft">${esc(c.note)}</p>` : ''}</details>`;
    }
    function bug(r) {
        const block = (title, text) => (text && text.trim() ? `<h2>${title}</h2><div class="card" style="white-space:pre-wrap">${esc(text.trim())}</div>` : '');
        const real = realLine(r.calls);
        const list = ordered(r);
        return page(r.title || 'Bug report', `${real ? `<p class="bad"><strong>${esc(real)}</strong></p>` : ''}<h1>${esc(r.title || 'Bug report')}</h1>
<p class="soft">${esc(r.page.url)}<br>${esc(when(r.at))}</p>
${block('Steps', r.steps)}${block('Expected', r.expected)}${block('What happened', r.actual)}
${r.picture ? `<h2>Picture</h2><img alt="The page when the report was made" src="${esc(r.picture)}">` : ''}
${r.file ? `<h2>See it yourself</h2><p><a class="get" download="${esc(r.file.name)}" href="data:application/json;base64,${base64(r.file.text)}">Open this page with the same answers</a></p><p class="soft">Saves a SpliceTap file with the answers this page got. Bring it into SpliceTap and turn on "${esc(r.file.scenario)}"${r.steps && r.steps.trim() ? '; then follow the steps' : ''}.</p>` : ''}
${r.watches && r.watches.length > 0 ? `<h2>Watched calls</h2><ul>${r.watches.map((w) => `<li><strong>${esc(w.name)}</strong>: <span class="${w.state === 'bad' ? 'bad' : w.state === 'ok' ? 'ok' : ''}">${{ ok: 'holds', bad: 'does not hold' }[w.state] || 'waiting'}</span><ul>${w.lines.map((l) => `<li>${esc(l.text)}${l.detail ? `, ${esc(l.detail)}` : ''}</li>`).join('')}</ul></li>`).join('')}</ul>` : ''}
${r.errors.length > 0 ? `<h2>Errors</h2>${r.errors.map((e) => `<details><summary class="bad">${esc(e.message)}</summary><pre>${esc([e.source, e.stack].filter(Boolean).join('\n'))}</pre></details>`).join('')}` : ''}
<h2>Calls (${list.length})</h2>${list.length === 0 ? '<p>None were seen.</p>' : list.map((c) => call(c, c.id === r.suspect)).join('\n')}
${r.missing.length > 0 ? `<h2>Not in this report</h2><ul>${r.missing.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}
<h2>Where</h2><table>${r.about.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>
<p class="soft">Made with SpliceTap ${esc(r.app)}.</p>`);
    }

    /** The same for a tracker that takes text. Code fences grow past any the text holds. */
    function bugText(r) {
        const fence = (text) => { const longest = Math.max(2, ...(text.match(/`+/g) || []).map((x) => x.length)); const f = '`'.repeat(longest + 1); return `${f}\n${text}\n${f}`; };
        const line = (text) => String(text).replace(/\s+/g, ' ').replace(/([\\`*_[\]<>|])/g, '\\$1');
        const list = ordered(r);
        const real = realLine(r.calls);
        const out = [];
        if (real) out.push(`**${real}**`, '');
        out.push(`# ${line(r.title || 'Bug report')}`, '', `Page: ${r.page.url}`, `At: ${when(r.at)}`, '');
        for (const [title, text] of [['Steps', r.steps], ['Expected', r.expected], ['What happened', r.actual]]) if (text && text.trim()) out.push(`## ${title}`, '', text.trim(), '');
        if (r.watches && r.watches.length > 0) out.push('## Watched calls', '', ...r.watches.map((w) => `- ${line(w.name)}: ${{ ok: 'holds', bad: '**does not hold**' }[w.state] || 'waiting'}. ${w.lines.map((l) => line(l.text + (l.detail ? `, ${l.detail}` : ''))).join('; ')}`), '');
        if (r.errors.length > 0) out.push('## Errors', '', ...r.errors.slice(0, 10).map((e) => `- ${line(e.message)}${e.source ? ` (${line(e.source)})` : ''}`), '');
        out.push('## Calls', '', ...list.slice(0, 30).map((c) => `- \`${`${c.method} ${c.url}`.replace(/`/g, "'")}\` ${line(stateOf(c))}${c.ms === undefined ? '' : `, ${Math.round(c.ms)} ms`}${c.changed ? ', **not real**' : ''}`), '');
        const s = list[0] && list[0].id === r.suspect ? list[0] : null;
        if (s && s.body) out.push('Sent by the first call:', '', fence(cut(pretty(s.body)).slice(0, 5000)), '');
        if (s && s.text) out.push('Its answer:', '', fence(cut(pretty(s.text)).slice(0, 5000)), '');
        if (r.missing.length > 0) out.push('## Not in this report', '', ...r.missing.map((m) => `- ${line(m)}`), '');
        out.push('## Where', '', ...r.about.map(([k, v]) => `- ${k}: ${line(v)}`), '');
        return out.join('\n');
    }

    /**
     * report: { name, url, at, runs: n, first, rows: [{ key, name, note }],
     *   states: [{ id, label }], cells: Map "key|state" -> { word, clues, notes,
     *   picture, other, mark, was: { word, picture } }, notCovered: [sentence], app }
     */
    function check(r) {
        const cells = Array.from(r.cells.values());
        const count = (word) => cells.filter((c) => c.word === word).length;
        const cell = (c) => (!c ? '<td class="soft">Not checked</td>' : `<td>${c.picture ? `<a href="#${esc(c.at)}"><img loading="lazy" alt="${esc(`${c.call}, ${c.label}: ${c.word}`)}" src="${esc(c.picture)}"></a>` : ''}<div class="word${c.word === 'Look here' ? ' bad' : ''}">${esc(c.word)}</div>${c.mark && c.mark.mark ? `<div>${c.mark.mark === 'bug' ? 'Marked as a bug' : 'Marked OK'}</div>` : ''}</td>`);
        cells.forEach((c, i) => { c.at = `case-${i + 1}`; });
        return page(`Page check: ${r.name}`, `<h1>Page check: ${esc(r.name)}</h1><p class="soft">${esc(r.url)}<br>${esc(when(r.at))}</p>
<p>${['Look here', 'Nothing noticed', 'Could not run'].map((w) => `${esc(w)}: ${count(w)}`).join('. ')}. "Nothing noticed" does not say that a screen is good. The pictures are for people to look at.</p>
${r.first ? `<h2>The page as it is</h2><img alt="The page with nothing broken" src="${esc(r.first)}">` : ''}
<h2>Every call in every state</h2><div class="scroll"><table class="grid"><thead><tr><th scope="col">Call</th>${r.states.map((s) => `<th scope="col">${esc(s.label)}</th>`).join('')}</tr></thead><tbody>
${r.rows.map((row) => `<tr><th scope="row"><code>${esc(row.name)}</code></th>${r.states.map((s) => cell(r.cells.get(`${row.key}|${s.id}`))).join('')}</tr>`).join('\n')}</tbody></table></div>
${r.notCovered.length > 0 ? `<h2>Not covered</h2><ul>${r.notCovered.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}
<h2>One by one</h2>${cells.map((c) => `<section class="card" id="${esc(c.at)}"><h3>${esc(c.call)}, ${esc(c.label)}: <span class="${c.word === 'Look here' ? 'bad' : ''}">${esc(c.word)}</span></h3><ul>${c.clues.concat(c.notes || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>${c.mark && (c.mark.mark || c.mark.note) ? `<p><strong>${c.mark.mark === 'bug' ? 'Bug' : c.mark.mark === 'ok' ? 'OK' : 'Note'}</strong> ${esc(c.mark.note)}</p>` : ''}${c.other ? `<h3>While it waited, or just after the failure</h3><img loading="lazy" alt="" src="${esc(c.other)}">` : ''}${c.picture ? `<h3>When it had settled</h3><img loading="lazy" alt="" src="${esc(c.picture)}">` : ''}${(c.more || []).map((src) => `<h3>Further down</h3><img loading="lazy" alt="" src="${esc(src)}">`).join('')}</section>`).join('\n')}
<p class="soft">Live connections were off. Nothing the page wrote reached a server after the first load. Made with SpliceTap ${esc(r.app)}.</p>`);
    }

    const api = { bug, bugText, check, realLine, esc, BODY_MAX };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapReport = api;
})(typeof window !== 'undefined' ? window : globalThis);
