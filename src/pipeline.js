/* global ReadableStream */
/**
 * SpliceTap: carrying out what was decided for one call (UMD).
 *
 * content/injected.js keeps the paths 0.1.0 had. A call whose rule uses
 * anything newer (rules that work together, faults, streams, files, changes
 * to the real answer, links to your own server, held calls, recordings,
 * shaky network) is carried out here instead, for fetch and XHR alike: the
 * result is always a Response, or a rejection. XHR delivers that Response
 * through the same code that delivers a real one.
 *
 * Runs in the page (MAIN world, inside content/main-world.bundle.js) and in
 * the test helper. It is handed injected.js's helpers, which use built-ins
 * captured before any page script; rule data is read by index and own
 * property only (Contract B in injected.js).
 *
 * A `call`: { url, rawUrl, method, bodyText, signal, startedAt, keepalive,
 *   headers(), send(changes), bodyBytes(changes), follow(rule, status, location) }.
 * `changes`: { url, method, headers, body }, what is not as the page sent it.
 */
(function (global) {
    'use strict';

    const REAL_BODY_MAX = 10 * 1024 * 1024;
    const NativePromise = Promise;
    const NativeTypeError = TypeError;
    const NativeUint8Array = Uint8Array;
    const NativeStream = typeof ReadableStream === 'function' ? ReadableStream : null;
    const later = typeof setTimeout === 'function' ? setTimeout : null;
    const jsonParse = JSON.parse;
    const jsonStringify = JSON.stringify;
    const objectCreate = Object.create;
    const objectKeys = Object.keys;
    const objectAssign = Object.assign;
    const isArray = Array.isArray;
    const TEXTUAL = /^(application\/(json|.*\+json|xml|.*\+xml|javascript|x-www-form-urlencoded|graphql.*|x-ndjson)|text\/|image\/svg)/i;

    function createPipeline(h) {
        const failure = () => new NativeTypeError('Failed to fetch');
        const EMPTY = Object.freeze(objectCreate(null));

        const quoted = (rule) => '"' + rule.name + '"';

        /** What fills in {{...}} for this rule and call (feature 10). */
        function details(call, rule, notes) {
            const out = objectCreate(null);
            let headers = null;
            out.url = call.url;
            out.method = call.method;
            out.bodyText = call.bodyText;
            Object.defineProperty(out, 'headers', { __proto__: null, get() { return headers || (headers = call.headers()); } });
            const seed = rule.response && rule.response.seed;
            if (typeof seed === 'string' && seed !== '') out.random = h.seeded(seed);
            const base = rule.count || 0;
            out.counter = () => base;
            out.onMissing = (name) => { notes[notes.length] = `The request has no ${h.slice(name, 8)}`; };
            return out;
        }

        /** A body with its placeholders filled; a recorded answer is served exactly as it was. */
        const filled = (r, body, fill) => {
            if (r.raw !== true) return h.renderBody(body, fill);
            return h.plainBody(body);
        };

        const noteText = (notes) => {
            let out = '';
            for (let i = 0; i < notes.length; i++) out += (i > 0 ? '. ' : '') + notes[i];
            return out === '' ? undefined : out;
        };

        // One log line for the rule that decided, and one for each rule that
        // worked with it, all with what the page got in the end.
        function report(call, rule, status, notes, more) {
            const outcome = objectAssign(objectCreate(null), more || EMPTY, {
                startedAt: call.startedAt,
                finalStatus: status > 0 ? status : 'failed',
                note: noteText(notes)
            });
            h.logInterception(rule, call.url, call.method, status > 0 ? status : 0, outcome);
            if (call.seen) {
                h.seenRule(call.seen, rule, outcome.note, true);
                if (outcome.redirectedTo) call.seen.to = outcome.redirectedTo;
            }
            const also = rule.also;
            if (!also) return;
            const type = rule.type || 'mock';
            if (also.where) {
                const real = type === 'delay' || (type === 'mock' && rule.response && rule.response.mode === 'patch') || rule.real;
                const put = objectAssign(objectCreate(null), outcome);
                put.note = real ? undefined : `No effect here: ${quoted(rule)} answered`;
                if (!real) put.redirectedTo = undefined;
                h.logInterception(also.where, call.url, call.method, status > 0 ? status : 0, put);
                if (call.seen) h.seenRule(call.seen, also.where, null, false);
            }
            if (also.wait) {
                const put = objectAssign(objectCreate(null), outcome);
                put.note = `Together with ${quoted(rule)}`;
                h.logInterception(also.wait, call.url, call.method, status > 0 ? status : 0, put);
                if (call.seen) h.seenRule(call.seen, also.wait, null, false);
            }
        }

        async function pause(ms, call, notes) {
            if (!(ms > 0)) return;
            if (call.keepalive) { // PER-45: it would die with the page
                notes[notes.length] = 'Delay skipped: keepalive request';
                return;
            }
            const since = Date.now();
            try {
                await h.sleepAbortable(ms, call.signal);
            } catch (error) {
                notes[notes.length] = `The page gave up after ${Math.round((Date.now() - since) / 100) / 10} s`;
                throw error;
            }
        }

        /** Feature 7 and 30: the address a redirect rule gives this call. */
        function newAddress(where, call) {
            const redirect = where.redirect || EMPTY;
            if (redirect.replace && redirect.replace.length > 0) return h.replaceText(call.url, redirect.replace).text;
            return h.computeRedirectUrl(call.url, where, call.rawUrl);
        }

        /** The real request, where the plan sends it. `trace.to`: the new address, for the log. */
        async function goReal(call, where, changes, trace) {
            if (call.seen) call.seen.left = true;
            if (!where) return call.send(changes);
            if (where.redirect && where.redirect.via === 'splicetap') {
                const bytes = await call.bodyBytes(changes);
                const result = await h.ask('link', {
                    __proto__: null, ruleId: where.id,
                    url: (changes && changes.url) || call.url,
                    method: (changes && changes.method) || call.method,
                    headers: bytes.headers, body: bytes.body
                }, call.signal);
                if (result && result.to) trace.to = result.to;
                if (!result || result.error || typeof result.status !== 'number') {
                    trace.note = (result && result.error) || 'Your own server could not be reached';
                    if (call.seen) call.seen.why = trace.note;
                    throw failure();
                }
                const response = h.buildMockResponse(h.hasNoBody(result.status, call.method) ? null : (result.bytes || ''),
                    result.status, result.statusText || '', result.headers, { __proto__: null, url: h.absoluteHref(call.url), type: h.responseTypeFor(call.url) });
                return response;
            }
            const to = newAddress(where, call);
            trace.to = to;
            return call.send(objectAssign(objectCreate(null), changes || EMPTY, { url: to }));
        }

        /** Bytes as a body that breaks off half way, or that takes `ms` to arrive. */
        function slowBody(bytes, fault, signal) {
            const half = fault.kind === 'half';
            const end = half ? Math.max(bytes.byteLength > 0 ? 1 : 0, Math.floor(bytes.byteLength / 2)) : bytes.byteLength;
            const parts = half ? 1 : Math.max(1, Math.min(20, end));
            const wait = half ? 0 : (fault.ms || 8000) / parts;
            let part = 0;
            return stream((controller) => new NativePromise((resolve) => {
                later(() => {
                    if (part >= parts || end === 0) {
                        if (half) controller.error(new NativeTypeError('network error'));
                        else controller.close();
                        resolve();
                        return;
                    }
                    const from = Math.floor(end * part / parts);
                    part++;
                    const to = Math.floor(end * part / parts);
                    controller.enqueue(new NativeUint8Array(bytes.buffer || bytes, (bytes.byteOffset || 0) + from, to - from));
                    if (!half && part >= parts) controller.close();
                    resolve();
                }, half && part >= parts ? 20 : wait);
            }), signal);
        }

        /** A body stream fed by pull(controller); it stops with the page's own abort. */
        function stream(pull, signal) {
            return new NativeStream({
                __proto__: null,
                start(controller) {
                    if (!signal) return;
                    signal.addEventListener('abort', () => {
                        try { controller.error(h.abortError(signal)); } catch (e) { /* already over */ }
                    }, { once: true });
                },
                pull(controller) {
                    return pull(controller).then(undefined, () => {});
                }
            });
        }

        function eventText(item, data) {
            let out = '';
            if (item.event) out += 'event: ' + item.event + '\n';
            if (item.id !== undefined && item.id !== '') out += 'id: ' + item.id + '\n';
            if (item.retry > 0) out += 'retry: ' + item.retry + '\n';
            let line = '';
            for (let i = 0; i <= data.length; i++) {
                const c = data[i];
                if (c !== undefined && c !== '\n' && c !== '\r') {
                    line += c;
                    continue;
                }
                if (c === '\r' && data[i + 1] === '\n') i++;
                out += 'data: ' + line + '\n';
                line = '';
            }
            return out + '\n';
        }

        /** Feature 15: a scripted answer that arrives in pieces. */
        function scriptBody(script, call, rule, notes) {
            const items = script.items;
            const rounds = script.repeat > 0 ? script.repeat : 1;
            let at = 0;
            const fill = details(call, rule, notes);
            return stream((controller) => new NativePromise((resolve) => {
                if (at >= items.length * rounds) {
                    if (script.end === 'open') return; // it stays open until the page closes it
                    later(() => {
                        if (script.end === 'break') controller.error(new NativeTypeError('network error'));
                        else controller.close();
                        resolve();
                    }, 0);
                    return;
                }
                const item = items[at % items.length];
                at++;
                later(() => {
                    const data = filled(rule.response || script, item.data, fill);
                    try { controller.enqueue(h.utf8Bytes(script.kind === 'sse' ? eventText(item, data) : data)); } catch (e) { /* closed by the page */ }
                    resolve();
                }, item.wait > 0 ? item.wait : 0);
            }), call.signal);
        }

        /** The JSON of a GraphQL answer: `data` and `errors`, both allowed together (feature 12). */
        function graphqlText(answer) {
            const out = objectCreate(null);
            if (answer.data !== undefined) out.data = answer.data;
            if (answer.errors !== undefined && answer.errors.length > 0) out.errors = answer.errors;
            return jsonStringify(out);
        }

        const RANGE = /^bytes=(\d*)-(\d*)$/;
        /** Feature 16: the asked slice of a file, as { from, to } or null. */
        function askedRange(value, size) {
            const m = typeof value === 'string' ? h.exec(RANGE, value) : null;
            if (!m || (m[1] === '' && m[2] === '')) return null;
            let from = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
            let to = m[1] === '' || m[2] === '' ? size - 1 : Math.min(size - 1, Number(m[2]));
            if (from > to || from >= size) return null;
            return { __proto__: null, from, to };
        }

        function markers(headers, rule) {
            headers['x-splicetap'] = 'true';
            headers['x-splicetap-rule'] = h.ruleMarker(rule);
            return headers;
        }

        /**
         * A made answer: { status, statusText, headers, body } where body is
         * text, bytes or a stream. Null (with a note) when it cannot be made.
         */
        async function madeAnswer(r, call, rule, notes) {
            const out = objectCreate(null);
            out.status = r.statusCode || 200;
            out.statusText = r.statusText !== undefined ? r.statusText : (h.reasonPhrase(out.status) || '');
            if (r.stream) {
                out.headers = h.withDefaultContentType(r.headers, r.stream.kind === 'sse' ? 'text/event-stream' : 'text/plain; charset=utf-8');
                out.body = scriptBody(r.stream, call, rule, notes);
                return out;
            }
            if (r.file) {
                const got = await h.ask('body', { __proto__: null, id: r.file.id }, call.signal);
                if (!got || !got.bytes) {
                    notes[notes.length] = `The file "${r.file.name}" is missing; the call went to the server`;
                    return null;
                }
                if (r.file.text === true) {
                    // Feature 34: a big answer kept outside its rule. It is
                    // text like any other answer, placeholders included.
                    const text = h.decodeUtf8(got.bytes);
                    out.headers = h.withDefaultContentType(r.headers);
                    try {
                        out.body = filled(r, text === null ? '' : text, details(call, rule, notes));
                    } catch (error) {
                        notes[notes.length] = `${error.message}; the call went to the server`;
                        return null;
                    }
                    return out;
                }
                out.headers = h.withDefaultContentType(r.headers, r.file.type || 'application/octet-stream');
                if (r.file.download && h.headerValue(out.headers, 'content-disposition') === undefined) {
                    out.headers['Content-Disposition'] = `attachment; filename="${h.fileName(r.file.download)}"`;
                }
                out.body = got.bytes;
                const size = got.bytes.byteLength;
                const range = out.status === 200 ? askedRange(h.headerValue(call.headers(), 'range'), size) : null;
                if (range) {
                    out.status = 206;
                    out.statusText = 'Partial Content';
                    out.headers['Content-Range'] = `bytes ${range.from}-${range.to}/${size}`;
                    out.body = got.bytes.slice(range.from, range.to + 1);
                }
                out.headers['Content-Length'] = `${out.body.byteLength}`;
                return out;
            }
            out.headers = h.withDefaultContentType(r.headers);
            if (r.graphql) {
                out.body = h.renderBody(graphqlText(r.graphql), objectAssign(details(call, rule, notes), { json: true }));
                return out;
            }
            try {
                out.body = filled(r, h.preferBodyText(r), details(call, rule, notes));
            } catch (error) {
                notes[notes.length] = `${error.message}; the call went to the server`;
                return null;
            }
            return out;
        }

        /** The real answer with this rule's changes: a made answer, or { pass, note } to hand it on as it is. */
        async function changedAnswer(r, real, call, rule, notes) {
            const pass = (note) => {
                if (note) notes[notes.length] = note;
                return null;
            };
            const patch = r.patch !== null && typeof r.patch === 'object' && !isArray(r.patch) && objectKeys(r.patch).length === 0 ? undefined : r.patch;
            const ops = r.ops && r.ops.length > 0 ? r.ops : null;
            const pairs = r.replace && r.replace.length > 0 ? r.replace : null;
            if (patch === undefined && !ops && !pairs) return pass();
            if (h.hasNoBody(real.status, call.method)) return pass('Nothing changed: the answer has no body');
            const essence = h.mimeEssence(real.headers.get('content-type'));
            const json = h.isJsonMime(essence);
            if (essence === 'text/event-stream') return pass('Nothing changed: the answer is a stream');
            if (!json && (patch !== undefined || ops)) return pass(`Nothing changed: the answer is not JSON (${essence || 'no content type'})`);
            if (!json && !h.matches(TEXTUAL, essence)) return pass(`Nothing changed: the answer is not text (${essence || 'no content type'})`);
            if (Number(real.headers.get('content-length')) > REAL_BODY_MAX) return pass('Nothing changed: the answer is larger than 10 MB');
            let text = await h.readCapped(real.clone().body, REAL_BODY_MAX);
            if (text === null) return pass('Nothing changed: the answer is larger than 10 MB');
            const before = text;
            const fill = details(call, rule, notes);
            if (patch !== undefined || ops) {
                let data;
                try {
                    data = jsonParse(text);
                } catch (e) {
                    return pass('Nothing changed: the answer is not valid JSON');
                }
                if (patch !== undefined) {
                    const payload = h.renderPatch(patch, fill);
                    const skipped = h.patchSkipReason(data, payload);
                    if (skipped) notes[notes.length] = skipped;
                    else text = h.jsonMergePatchText(text, payload, true);
                }
                if (ops) {
                    const done = h.applyAnswerOps(text, h.renderPatch(ops, fill));
                    text = done.text;
                    if (done.missing.length > 0) notes[notes.length] = 'Nothing found at ' + h.join(done.missing, ', ');
                    if (done.emptied.length > 0) notes[notes.length] = 'Emptied ' + h.join(done.emptied, ', ');
                }
            }
            if (pairs) {
                const done = h.replaceText(text, h.renderPatch(pairs, fill));
                text = done.text;
                if (done.count === 0) notes[notes.length] = 'Nothing found to replace';
            }
            if (text === before) return pass();
            const out = objectCreate(null);
            const served = servedStatus(r, real);
            out.status = served.status;
            out.statusText = served.statusText;
            out.headers = h.patchedHeaders(real.headers);
            out.body = text;
            return out;
        }

        function servedStatus(r, real) {
            const given = r.patchStatus;
            const own = Number.isInteger(given) && given >= 200 && given <= 599;
            return { __proto__: null, own, status: own ? given : real.status, statusText: own ? h.reasonPhrase(given) : real.statusText };
        }

        async function bytesOf(body) {
            if (body === null || body === undefined) return new NativeUint8Array(0);
            if (typeof body === 'string') return h.utf8Bytes(body);
            return new NativeUint8Array(body.buffer ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : body);
        }

        const isStream = (body) => NativeStream !== null && body instanceof NativeStream;

        /** A made answer as the Response the page gets. */
        async function toResponse(made, r, call, rule, real) {
            let body = h.hasNoBody(made.status, call.method) ? null : made.body;
            const fault = r.fault;
            if (body !== null && !isStream(body) && fault && (fault.kind === 'half' || fault.kind === 'trickle')) {
                const bytes = await bytesOf(body);
                if (h.headerValue(made.headers, 'content-length') === undefined) made.headers['Content-Length'] = `${bytes.byteLength}`;
                body = slowBody(bytes, fault, call.signal);
            }
            markers(made.headers, rule);
            const as = real
                ? { __proto__: null, url: real.url, redirected: real.redirected, type: real.type }
                : { __proto__: null, url: h.absoluteHref(call.url), type: h.responseTypeFor(call.url) };
            return h.buildMockResponse(body, made.status, made.statusText, made.headers, as);
        }

        /** Never answers: pending until the page gives up. */
        function silence(call, rule, notes) {
            return new NativePromise((resolve, reject) => {
                const signal = call.signal;
                if (!signal) return;
                signal.addEventListener('abort', () => {
                    notes[notes.length] = `The page gave up after ${Math.round((Date.now() - call.startedAt) / 100) / 10} s`;
                    report(call, rule, 0, notes);
                    reject(h.abortError(signal));
                }, { once: true });
            });
        }

        /** Carry out one decided rule. `changes`: what already differs from the page's own request. */
        async function answer(call, rule, changes) {
            const type = rule.type || 'mock';
            const also = rule.also || EMPTY;
            const where = also.where || (type === 'redirect' ? rule : null);
            const wait = also.wait || (type === 'delay' ? rule : null);
            const waitMs = wait ? wait.delayMs : 0;
            const notes = [];
            if (rule.note) notes[0] = rule.note;
            const trace = objectCreate(null);
            const more = () => (trace.to ? { __proto__: null, redirectedTo: trace.to } : null);
            const fail = (error) => {
                if (trace.note) notes[notes.length] = trace.note;
                report(call, rule, 0, notes, more());
                return error;
            };

            if (type === 'block') {
                try { await pause(waitMs, call, notes); } catch (error) { throw fail(error); }
                throw fail(failure());
            }
            if (type !== 'mock' || rule.real) {
                if (rule.real) notes[notes.length] = 'Its answers are used up; the real server answered';
                let real;
                try {
                    await pause(waitMs, call, notes);
                    real = await goReal(call, where, changes, trace);
                } catch (error) {
                    throw fail(error);
                }
                report(call, rule, real.status, notes, more());
                return real;
            }

            const r = rule.response || EMPTY;
            const mode = r.mode || 'static';
            const fault = r.fault;
            const total = waitMs + (r.delay || 0);

            if (r.sent === 'lost' && mode !== 'patch') {
                notes[notes.length] = 'Sent to the server; its answer was thrown away';
                try {
                    const lost = await goReal(call, where, changes, trace);
                    if (lost.body) lost.body.cancel().then(undefined, () => {});
                } catch (error) {
                    if (call.signal && call.signal.aborted) throw fail(error);
                }
            }
            if (fault && fault.kind === 'offline') {
                try { await pause(total, call, notes); } catch (error) { throw fail(error); }
                throw fail(failure());
            }
            if (fault && fault.kind === 'never') {
                h.logInterception(rule, call.url, call.method, null, { __proto__: null, note: notes.length > 0 ? noteText(notes) + '. Never answers' : 'Never answers' });
                if (call.seen) h.seenRule(call.seen, rule, 'Never answers', true);
                return silence(call, rule, notes);
            }

            let real = null;
            let made = null;
            try {
                if (mode === 'patch') {
                    if (rule.base) { // a shaken mock: its own answer is the one that changes
                        const own = await madeAnswer(rule.base, call, rule, notes);
                        real = own ? await toResponse(own, EMPTY, call, rule, null) : await goReal(call, where, changes, trace);
                    } else {
                        real = await goReal(call, where, changes, trace);
                    }
                    if (call.seen) h.seenReal(call.seen, real);
                    made = await changedAnswer(r, real, call, rule, notes);
                    const breaks = fault && (fault.kind === 'half' || fault.kind === 'trickle');
                    if (made === null && breaks && !h.hasNoBody(real.status, call.method)) {
                        const served = servedStatus(r, real);
                        made = { __proto__: null, status: served.status, statusText: served.statusText, headers: h.patchedHeaders(real.headers), body: await real.clone().arrayBuffer() };
                        const length = real.headers.get('content-length');
                        if (length !== null && !real.headers.get('content-encoding')) made.headers['content-length'] = length;
                    }
                } else if (mode === 'code') {
                    made = await codeAnswer(r, call, rule, where, changes, trace, notes);
                    if (made && made.real) {
                        real = made.real;
                        made = null;
                    }
                } else {
                    made = await madeAnswer(r, call, rule, notes);
                    if (made === null) real = await goReal(call, where, changes, trace);
                }
                await pause(total, call, notes);
                if (call.signal && call.signal.aborted) throw h.abortError(call.signal);
            } catch (error) {
                throw fail(error);
            }

            if (made === null) {
                const served = servedStatus(r, real);
                report(call, rule, served.status, notes, more());
                return served.own ? h.overrideResponse(real, {
                    __proto__: null, status: served.status, statusText: served.statusText, ok: served.status >= 200 && served.status < 300
                }) : real;
            }
            const location = !real && made.status >= 300 && made.status < 400 ? h.headerValue(made.headers, 'location') : undefined;
            if (location) return call.follow(rule, made.status, `${location}`);
            report(call, rule, made.status, notes, more());
            return toResponse(made, r, call, rule, real);
        }

        /** Code that answers, which may see the real answer first (feature 11). */
        async function codeAnswer(r, call, rule, where, changes, trace, notes, given) {
            // `given`: its part of a batch's real answer, or null while that is not here yet.
            const fn = h.codeFunction(rule, r.codeKey);
            const sees = r.codeSees === 'answer';
            let real = null;
            let seen;
            if (sees) {
                real = given || await goReal(call, where, changes, trace);
                if (call.seen && !given) h.seenReal(call.seen, real);
                const text = h.hasNoBody(real.status, call.method) ? '' : await h.readCapped(real.clone().body, REAL_BODY_MAX);
                if (text === null) {
                    notes[notes.length] = 'The real answer is larger than 10 MB, so the code was not run';
                    return { __proto__: null, real };
                }
                let json;
                try { json = jsonParse(text); } catch (e) { json = undefined; }
                seen = { status: real.status, headers: h.plainHeaders(real.headers), body: text, json };
            }
            const produced = typeof fn === 'function'
                ? await h.runCode(fn, h.codeRequest(call.url, call.method, call.headers(), call.bodyText), rule, seen)
                : fn;
            if (produced.note !== undefined) {
                notes[notes.length] = produced.note;
                return { __proto__: null, real: real || (given === null ? null : await goReal(call, where, changes, trace)) };
            }
            if (sees && !produced.envelope) { // only a body was returned: the rest is the real answer's
                const headers = h.patchedHeaders(real.headers);
                return { __proto__: null, status: real.status, statusText: real.statusText, headers, body: produced.text };
            }
            return { __proto__: null, status: produced.status, statusText: produced.statusText, headers: produced.headers, body: produced.text };
        }

        // --- Feature 12: a batch, each operation answered alone ---------------------

        function wholeAnswerForBatch(rule) {
            const body = rule.response && rule.response.mode !== 'patch' ? (typeof rule.response.bodyText === 'string' ? rule.response.bodyText : rule.response.body) : undefined;
            if (isArray(body)) return true;
            if (typeof body !== 'string') return false;
            try { return isArray(jsonParse(body)); } catch (e) { return false; }
        }

        /** The Response for a batch, or null when it cannot be split. */
        async function batchAnswer(call, changes) {
            const operations = h.splitArray(call.bodyText);
            if (operations === null || operations.length === 0) return null;
            const parts = [];
            const rest = [];
            const plans = [];
            const said = [];
            let slowest = 0;
            for (let i = 0; i < operations.length; i++) {
                const one = objectAssign(objectCreate(null), call, { bodyText: operations[i] });
                const rule = h.findRule({ __proto__: null, url: call.url, method: call.method, headers: call.headers(), bodyText: operations[i] }, call.rawUrl, null, true);
                plans[i] = rule;
                parts[i] = null;
                const type = rule ? rule.type || 'mock' : null;
                const r = rule && rule.response;
                // Code that wants the real answer runs once that is here.
                if (type === 'mock' && r && !rule.real && (r.mode || 'static') !== 'patch' && !(r.mode === 'code' && r.codeSees === 'answer')) {
                    const notes = [`One of ${operations.length} operations`];
                    const ms = (rule.also && rule.also.wait ? rule.also.wait.delayMs : 0) + (r.delay || 0);
                    if (ms > slowest) slowest = ms;
                    let text;
                    if (r.fault || r.stream || r.file) {
                        text = '{"data":null,"errors":[{"message":"The connection was lost"}]}';
                        notes[1] = 'In a batch, one operation cannot lose its connection alone, so it answers with an error';
                    } else if (r.mode === 'code') {
                        const made = await codeAnswer(r, one, rule, null, changes, objectCreate(null), notes, null);
                        text = made.body;
                        if (typeof text !== 'string' || text === '') said[i] = notes; // not sent alone: it goes with the rest
                    } else {
                        const made = await madeAnswer(r, one, rule, notes);
                        text = made ? made.body : null;
                    }
                    if (typeof text === 'string' && text !== '') {
                        parts[i] = text;
                        report(one, rule, 200, notes);
                        continue;
                    }
                } else if (type === 'block') {
                    parts[i] = '{"data":null,"errors":[{"message":"Blocked"}]}';
                    report(one, rule, 0, [`One of ${operations.length} operations`]);
                    continue;
                }
                rest[rest.length] = i;
            }
            let real = null;
            if (rest.length > 0) {
                let where = null;
                let body = '[';
                for (let i = 0; i < rest.length; i++) {
                    body += (i > 0 ? ',' : '') + operations[rest[i]];
                    const rule = plans[rest[i]];
                    if (rule && (rule.type === 'redirect' || (rule.also && rule.also.where))) where = rule.type === 'redirect' ? rule : rule.also.where;
                    const ms = rule ? (rule.type === 'delay' ? rule.delayMs : (rule.also && rule.also.wait ? rule.also.wait.delayMs : 0) + (rule.response && rule.response.mode === 'code' && !rule.real ? rule.response.delay || 0 : 0)) : 0;
                    if (ms > slowest) slowest = ms;
                }
                const trace = objectCreate(null);
                real = await goReal(call, where, rest.length === operations.length ? changes : objectAssign(objectCreate(null), changes || EMPTY, { body: body + ']' }), trace);
                const text = await h.readCapped(real.clone().body, REAL_BODY_MAX);
                const answers = text === null ? null : h.splitArray(text);
                if (answers === null || answers.length !== rest.length) {
                    for (let i = 0; i < rest.length; i++) if (plans[rest[i]]) report(call, plans[rest[i]], real.status, ['The server did not answer the batch with a list, so its answer went through as it is']);
                    return real;
                }
                for (let i = 0; i < rest.length; i++) {
                    const at = rest[i];
                    const rule = plans[at];
                    parts[at] = answers[i];
                    if (!rule) continue;
                    const notes = said[at] || [`One of ${operations.length} operations`];
                    if ((rule.type || 'mock') === 'mock' && rule.response && rule.response.mode === 'code' && !rule.real && !said[at]) {
                        const single = h.buildMockResponse(answers[i], 200, 'OK', { __proto__: null, 'Content-Type': 'application/json' });
                        const made = await codeAnswer(rule.response, objectAssign(objectCreate(null), call, { bodyText: operations[at] }), rule, null, null, trace, notes, single);
                        if (typeof made.body === 'string' && made.body !== '') parts[at] = made.body;
                    } else if ((rule.type || 'mock') === 'mock' && rule.response && rule.response.mode === 'patch') {
                        const single = h.buildMockResponse(answers[i], 200, 'OK', { __proto__: null, 'Content-Type': 'application/json' });
                        const made = await changedAnswer(rule.response, single, objectAssign(objectCreate(null), call, { bodyText: operations[at] }), rule, notes);
                        if (made) parts[at] = made.body;
                    }
                    report(call, rule, real.status, notes, trace.to ? { __proto__: null, redirectedTo: trace.to } : null);
                }
            }
            if (slowest > 0) await h.sleepAbortable(slowest, call.signal);
            const headers = real ? h.patchedHeaders(real.headers) : h.withDefaultContentType(null);
            headers['x-splicetap'] = 'true';
            return h.buildMockResponse('[' + h.join(parts, ',') + ']', real ? real.status : 200, real ? real.statusText : 'OK', headers,
                { __proto__: null, url: h.absoluteHref(call.url), type: h.responseTypeFor(call.url) });
        }

        /** Carry out the rule that decided `call`. */
        async function run(call, rule, changes) {
            if (rule.batch) {
                if (!wholeAnswerForBatch(rule) && call.bodyIsText) {
                    const joined = await batchAnswer(call, changes);
                    if (joined !== null) return joined;
                }
                // Files travel with it, or it cannot be read: one answer for all.
                const again = h.findRule({ __proto__: null, url: call.url, method: call.method, headers: call.headers(), bodyText: call.bodyText, whole: true }, call.rawUrl, null, true);
                return again ? answer(call, again, changes) : call.send(changes);
            }
            return answer(call, rule, changes);
        }

        // --- Features 20 and 11: a call taken over before anything else ---------------

        /** Must this call be taken over from its very start? Asked before anything happens to it. */
        function takesWhole(call) {
            const asked = { __proto__: null, url: call.url, method: call.method, headers: call.headers(), bodyText: call.bodyText };
            const request = h.askHold(asked, call.rawUrl, 'request');
            const reply = h.askHold(asked, call.rawUrl, 'answer');
            let code = false;
            if (call.method !== 'GET' && call.method !== 'HEAD') {
                const rule = h.findRule(asked, call.rawUrl, 'requestBody', false);
                code = !!rule;
            }
            return request || reply || code ? { __proto__: null, request, reply } : null;
        }

        async function changedRequest(call, rule, changes) {
            const config = rule.requestBody || EMPTY;
            const notes = [];
            const out = objectAssign(objectCreate(null), changes || EMPTY);
            if (config.mode === 'code') {
                const fn = h.codeFunction(rule, config.codeKey);
                const got = typeof fn === 'function'
                    ? await h.runRaw(fn, h.codeRequest(call.url, call.method, call.headers(), call.bodyText))
                    : fn;
                if (got.note !== undefined) {
                    notes[0] = got.note;
                } else if (got.value === null || typeof got.value !== 'object') {
                    notes[0] = 'The code returned nothing to change; the request went out as it was';
                } else {
                    const value = got.value;
                    if (typeof value.url === 'string') out.url = h.resolveUrl(value.url);
                    if (typeof value.method === 'string') out.method = h.upper(value.method);
                    let kept = '';
                    if (value.headers !== null && typeof value.headers === 'object') {
                        out.headers = objectAssign(objectCreate(null), call.headers());
                        const names = objectKeys(value.headers);
                        for (let i = 0; i < names.length; i++) {
                            const name = h.lower(names[i]);
                            if (name === 'cookie' || name === 'origin' || name === 'host' || name === 'referer') {
                                kept += (kept === '' ? '' : ', ') + names[i];
                                continue;
                            }
                            // One header, however either side writes its name.
                            const had = objectKeys(out.headers);
                            for (let j = 0; j < had.length; j++) if (h.lower(had[j]) === name) delete out.headers[had[j]];
                            out.headers[names[i]] = `${value.headers[names[i]]}`;
                        }
                    }
                    if (value.body !== undefined) out.body = value.body !== null && typeof value.body === 'object' ? jsonStringify(value.body) : value.body;
                    notes[0] = 'Request rewritten by code' + (kept === '' ? '' : `. ${kept}: the browser's own, left as it was`);
                }
            } else {
                const rewritten = h.rewriteRequestBody(rule, call.bodyText, details(call, rule, notes));
                if (rewritten && rewritten.changed) {
                    out.body = rewritten.body;
                    if (rewritten.json && h.headerValue(call.headers(), 'content-type') === undefined) {
                        out.headers = objectAssign(objectCreate(null), call.headers(), { 'content-type': 'application/json' });
                    }
                }
                notes[notes.length] = rewritten ? rewritten.note : 'Request body left as it is';
            }
            return { __proto__: null, changes: out, note: noteText(notes) };
        }

        const apply = (call, changes) => {
            const out = objectAssign(objectCreate(null), call);
            if (changes.url !== undefined) { out.url = changes.url; out.rawUrl = changes.url; }
            if (changes.method !== undefined) out.method = changes.method;
            if (changes.headers !== undefined) out.headers = () => changes.headers;
            if (changes.body !== undefined) { out.bodyText = typeof changes.body === 'string' ? changes.body : null; out.bodyIsText = typeof changes.body === 'string'; }
            return out;
        };

        const heldView = (call, extra) => objectAssign({
            __proto__: null, url: call.url, method: call.method, headers: h.plainRecord(call.headers()), body: call.bodyText
        }, extra);

        /** The answer the person typed for a held call. */
        const typedAnswer = (call, given) => h.buildMockResponse(h.hasNoBody(given.status, call.method) ? null : `${given.body === undefined || given.body === null ? '' : given.body}`,
            given.status || 200, given.statusText || h.reasonPhrase(given.status || 200) || '', h.withDefaultContentType(given.headers),
            { __proto__: null, url: h.absoluteHref(call.url), type: h.responseTypeFor(call.url) });

        async function whole(first, taken) {
            let call = first;
            let changes = null;
            let edited = false;
            if (call.seen) call.seen.held = true;
            if (taken.request) {
                const reply = await h.ask('hold', heldView(call, { phase: 'request', holdId: taken.request.id }), call.signal);
                const action = reply ? reply.action : 'go';
                if (action === 'fail') throw failure();
                if (action === 'answer') return typedAnswer(call, reply);
                if (reply && reply.changes) {
                    changes = objectAssign(objectCreate(null), reply.changes);
                    edited = changes.body !== undefined;
                    call = apply(call, changes);
                }
                if (action === 'twice') {
                    const second = call.send(changes, true);
                    second.then((response) => h.tell('second', { __proto__: null, status: response.status }), () => h.tell('second', { __proto__: null, status: 0 }));
                }
            }
            let bodyRule = null;
            let bodyNote;
            if (!edited && call.method !== 'GET' && call.method !== 'HEAD') {
                bodyRule = h.findRule({ __proto__: null, url: call.url, method: call.method, headers: call.headers(), bodyText: call.bodyText }, call.rawUrl, 'requestBody', true);
                if (bodyRule) {
                    const done = await changedRequest(call, bodyRule, changes);
                    changes = done.changes;
                    bodyNote = done.note;
                    call = apply(call, changes);
                }
            }
            if (call.seen && changes) call.seen.sent = objectAssign(objectCreate(null), changes, typeof changes.body === 'string' ? EMPTY : { body: undefined });
            let response;
            try {
                const rule = h.findRule({ __proto__: null, url: call.url, method: call.method, headers: call.headers(), bodyText: call.bodyText }, call.rawUrl, null, true);
                response = rule ? await run(call, rule, changes) : await call.send(changes);
            } catch (error) {
                if (bodyRule) h.logInterception(bodyRule, call.url, call.method, null, { __proto__: null, finalStatus: 'failed', startedAt: call.startedAt, note: bodyNote });
                throw error;
            }
            if (bodyRule) h.logInterception(bodyRule, call.url, call.method, response.status, { __proto__: null, finalStatus: response.status, startedAt: call.startedAt, note: bodyNote });
            if (!taken.reply) return response;
            const essence = h.mimeEssence(response.headers.get('content-type'));
            const readable = h.matches(TEXTUAL, essence) && essence !== 'text/event-stream';
            const text = readable && response.body ? await h.readCapped(response.clone().body, 2 * 1024 * 1024) : null;
            const reply = await h.ask('hold', heldView(call, {
                phase: 'answer', holdId: taken.reply.id,
                response: { status: response.status, statusText: response.statusText, headers: h.plainHeaders(response.headers), body: text }
            }), call.signal);
            if (!reply || reply.action === 'go') {
                if (!reply || !reply.response) return response;
                const given = objectAssign({ __proto__: null, status: response.status, statusText: response.statusText, headers: h.patchedHeaders(response.headers), body: text }, reply.response);
                return typedAnswer(call, given);
            }
            if (reply.action === 'answer') return typedAnswer(call, reply);
            throw failure();
        }

        /** For a synchronous XHR: what can be said at once, or null. */
        function atOnce(call, rule) {
            const r = rule.response;
            if ((rule.type || 'mock') !== 'mock' || !r || rule.real || (r.mode || 'static') !== 'static' || r.stream || r.file || r.sent === 'lost') return null;
            if (r.fault) return r.fault.kind === 'offline' ? { __proto__: null, failed: true } : null;
            const status = r.statusCode || 200;
            const fill = details(call, rule, []);
            let text;
            try {
                text = r.graphql ? h.renderBody(graphqlText(r.graphql), objectAssign(fill, { json: true })) : filled(r, h.preferBodyText(r), fill);
            } catch (e) {
                return null;
            }
            return { __proto__: null, status, statusText: r.statusText !== undefined ? r.statusText : h.reasonPhrase(status), text, headers: markers(h.withDefaultContentType(r.headers), rule) };
        }

        return { run, whole, takesWhole, atOnce, newAddress };
    }

    const api = { createPipeline };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapPipeline = api;
})(typeof window !== 'undefined' ? window : globalThis);
