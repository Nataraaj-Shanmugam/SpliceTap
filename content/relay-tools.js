/**
 * SpliceTap relay tools (ISOLATED world, inside content/relay.bundle.js).
 *
 * What the relay does for a page beyond answering "which rule": files and
 * linked servers fetched through the background (features 16 and 30), held
 * calls (20), the list of calls a panel shows (2), recordings (4), watches
 * (24), the last 50 calls kept ready for a bug report (27), and the tag that
 * says a page is not real (25).
 *
 * content/content.js creates it with the few things it needs, so it runs the
 * same in a unit test. Nothing here is kept beyond the page.
 */
(function (global) {
    'use strict';

    const RING_CALLS = 1000;
    const RING_BYTES = 20 * 1024 * 1024;
    const LIST_BODY = 2 * 1024 * 1024;
    const RECORD_BODY = 5 * 1024 * 1024;
    const READY_CALLS = 50;
    const READY_BODY = 100 * 1024;
    const READY_BYTES = 10 * 1024 * 1024;
    const SOCKET_MESSAGES = 2000;
    const SOCKET_BYTES = 20 * 1024 * 1024;
    const HELD_MAX = 20;
    const HELD_MS = 5 * 60 * 1000;
    const BEAT_MS = 1000;
    const BEATS_MISSED = 3;
    const PORT = 'splicetap-calls';
    const TAG_ID = 'splicetap-page-tag';

    function toBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(binary);
    }
    function fromBase64(text) {
        const binary = atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    /**
     * @param {object} deps
     *   window, document, runtime (chrome.runtime), matcher, watches (SpliceTapWatches),
     *   reply(id, result), command(detail), changed(): the tab's local part changed,
     *   event(event): told to the background with the next batch, later(fn, ms), send(message): Promise
     */
    function createRelayTools(deps) {
        const { matcher, later } = deps;
        const frame = Math.random().toString(36).slice(2, 10);
        const top = (() => { try { return deps.window.top === deps.window; } catch (e) { return false; } })();

        const ring = new Map();       // call id -> record
        let ringBytes = 0;
        let socketMessages = 0;
        let socketBytes = 0;
        const errors = [];
        const ports = new Set();
        const held = new Map();       // ask id -> { view, at }
        let holds = [];
        let lastBeat = 0;
        let beatTimer = null;
        let tab = {};
        let madeCalls = 0;
        let fromStart = null; // were calls kept from the page's first moment?
        const watching = deps.watches ? deps.watches.createWatches() : null;
        const files = new Map();      // body id -> bytes, for a while

        // --- What the page's script is asked to do ------------------------------

        /** The part of the tab's state this frame adds by itself. */
        function local() {
            const wants = [];
            if (ports.size > 0 || tab.observe) wants.push(LIST_BODY);
            if (tab.record || tab.check) wants.push(RECORD_BODY);
            if (tab.ready) wants.push(READY_BODY);
            if (watching && watching.list().length > 0) wants.push(LIST_BODY);
            const out = {};
            if (wants.length > 0) out.observe = Math.max.apply(null, wants);
            if (holds.length > 0) out.holds = holds;
            return out;
        }

        // --- The ring of calls -----------------------------------------------------

        const sizeOf = (r) => (r.body ? r.body.length : 0) + (r.text ? r.text.length : 0) + (r.bytes ? r.bytes.byteLength : 0)
            + (r.real && r.real.text ? r.real.text.length : 0) + 500
            + (r.items ? r.items.reduce((sum, item) => sum + (typeof item.data === 'string' ? item.data.length : 0) + 60, 0) : 0);

        function trim() {
            const small = ports.size === 0 && !tab.observe && !tab.record && !tab.check && !(watching && watching.list().length > 0);
            const calls = small ? READY_CALLS : RING_CALLS;
            const bytes = small ? READY_BYTES : RING_BYTES;
            for (const [id, record] of ring) {
                if (ring.size <= calls && ringBytes <= bytes) break;
                ring.delete(id);
                ringBytes -= record.kept;
                if (record.items) for (const item of record.items) { socketMessages--; socketBytes -= itemSize(item); }
            }
        }

        function operations(record) {
            if (!record.body || !matcher.graphqlOperations) return undefined;
            try {
                const list = matcher.graphqlOperations(record.body, record.url);
                return list.length > 0 ? list.map((o) => ({ name: o.name, type: o.type })) : undefined;
            } catch (e) {
                return undefined;
            }
        }

        /** One call as a list shows it: no bodies. */
        function brief(record) {
            const out = {};
            for (const key of ['id', 'kind', 'at', 'url', 'method', 'status', 'statusText', 'ms', 'failed', 'rule', 'with', 'note', 'left', 'to', 'held', 'done', 'graphql', 'bodyNote', 'more', 'broke', 'socket', 'closed', 'dropped']) {
                if (record[key] !== undefined) out[key] = record[key];
            }
            out.type = record.headers2 ? String(record.headers2['content-type'] || '') : '';
            out.size = record.text !== undefined ? record.text.length : record.bytes ? record.bytes.byteLength : null;
            out.sentSize = record.body ? record.body.length : 0;
            if (record.items) out.messages = record.items.length + (record.dropped || 0);
            out.changed = !!record.rule || !!record.sent;
            return out;
        }

        /** One call with everything, bytes as text. */
        function full(record) {
            const out = Object.assign({}, record);
            delete out.kept;
            if (out.bytes) out.bytes = toBase64(out.bytes);
            if (out.real && out.real.bytes) out.real = Object.assign({}, out.real, { bytes: toBase64(out.real.bytes) });
            return out;
        }

        // Feature 15: one message of a live connection. The oldest go first.
        const itemSize = (item) => (typeof item.data === 'string' ? item.data.length : 0) + 60;
        function socketItem(record, item) {
            const items = record.items || (record.items = []);
            items.push(item);
            record.kept += itemSize(item);
            ringBytes += itemSize(item);
            socketMessages++;
            socketBytes += itemSize(item);
            for (const other of ring.values()) {
                while (other.items && other.items.length > 0 && (socketMessages > SOCKET_MESSAGES || socketBytes > SOCKET_BYTES)) {
                    const gone = other.items.shift();
                    other.dropped = (other.dropped || 0) + 1;
                    const size = itemSize(gone);
                    other.kept -= size;
                    ringBytes -= size;
                    socketMessages--;
                    socketBytes -= size;
                }
                if (socketMessages <= SOCKET_MESSAGES && socketBytes <= SOCKET_BYTES) break;
            }
            tell({ type: 'item', id: record.id, item, count: items.length });
        }

        function seen(detail) {
            if (!detail || typeof detail !== 'object' || typeof detail.id !== 'number') return;
            const id = frame + '.' + detail.id;
            let record = ring.get(id);
            if (!record) {
                if (typeof detail.url !== 'string') return;
                record = { id, frame, kept: 0 };
                ring.set(id, record);
            }
            if (detail.item) {
                socketItem(record, detail.item);
                return;
            }
            ringBytes -= record.kept;
            if (detail.done === true) {
                // The answer's headers; `headers` stays the request's.
                Object.assign(record, detail, { id, headers: record.headers, headers2: detail.headers || {} });
                if (record.left === undefined) record.left = !record.rule;
            } else {
                Object.assign(record, detail, { id });
                if (record.graphql === undefined) record.graphql = operations(record);
            }
            record.kept = sizeOf(record);
            ringBytes += record.kept;
            trim();
            if (watching && watching.add(record)) tellWatches();
            tell({ type: 'call', call: brief(record) });
            if (record.done && tab.record && record.kind !== 'beacon') ship(record);
            checkCall(record, detail);
        }

        // --- Panels ------------------------------------------------------------------

        function tell(message) {
            const out = Object.assign({ frame, top }, message);
            for (const port of ports) {
                try { port.postMessage(out); } catch (e) { drop(port); }
            }
        }
        function tellWatches() {
            tell({ type: 'watches', results: watching.results() });
        }
        const tellHeld = () => tell({
            type: 'held', calls: Array.from(held, ([id, h]) => Object.assign({ id: frame + '.' + id, at: h.at, until: h.at + HELD_MS }, h.view))
        });

        function hello(port) {
            port.postMessage({
                type: 'hello', frame, top, url: deps.window.location.href,
                calls: Array.from(ring.values(), brief), errors: errors.slice(), early: fromStart === true
            });
            if (watching && watching.list().length > 0) port.postMessage({ type: 'watches', frame, top, results: watching.results() });
            if (held.size > 0) tellHeld();
        }

        function drop(port) {
            if (!ports.delete(port)) return;
            // The connection closed: every held call goes on, unchanged.
            if (ports.size === 0) letGo();
            deps.changed();
        }

        function letGo() {
            holds = [];
            const waiting = Array.from(held.keys());
            held.clear();
            for (const id of waiting) deps.reply(id, { action: 'go' });
            if (waiting.length > 0) tellHeld();
        }

        function checkBeat() {
            beatTimer = null;
            const now = Date.now();
            if (holds.length === 0 && held.size === 0) return;
            if (now - lastBeat > BEATS_MISSED * BEAT_MS + 200) {
                letGo();
                deps.changed();
                return;
            }
            let late = false;
            for (const [id, h] of held) {
                if (now - h.at < HELD_MS) continue;
                held.delete(id);
                deps.reply(id, { action: 'go' });
                late = true;
            }
            if (late) tellHeld();
            beatTimer = later(checkBeat, BEAT_MS);
        }

        function hold(id, view) {
            if (ports.size === 0 || holds.length === 0 || held.size >= HELD_MAX) {
                deps.reply(id, { action: 'go' });
                if (held.size >= HELD_MAX) tell({ type: 'note', text: `${HELD_MAX} calls are held already; ${view.method} ${view.url} went on` });
                return;
            }
            held.set(id, { view, at: Date.now() });
            tellHeld();
        }

        const own = (id) => (typeof id === 'string' && id.startsWith(frame + '.') ? id.slice(frame.length + 1) : null);

        function onPort(port) {
            if (!port || port.name !== PORT || (port.sender && deps.runtime.id && port.sender.id !== deps.runtime.id)) return;
            ports.add(port);
            port.onDisconnect.addListener(() => drop(port));
            port.onMessage.addListener((message) => {
                if (!message || typeof message !== 'object') return;
                lastBeat = Date.now();
                const id = own(message.id);
                switch (message.type) {
                    case 'get': {
                        const record = id !== null && ring.get(message.id);
                        if (record) port.postMessage({ type: 'full', frame, ask: message.ask, call: full(record) });
                        break;
                    }
                    case 'search': {
                        const text = String(message.text || '').toLowerCase();
                        const has = (v) => typeof v === 'string' && v.toLowerCase().includes(text);
                        port.postMessage({
                            type: 'found', frame, ask: message.ask,
                            ids: Array.from(ring.values()).filter((r) => has(r.body) || has(r.text)).map((r) => r.id)
                        });
                        break;
                    }
                    case 'holds':
                        holds = Array.isArray(message.holds) ? message.holds.slice(0, 20) : [];
                        if (beatTimer === null) beatTimer = later(checkBeat, BEAT_MS);
                        deps.changed();
                        break;
                    case 'release': {
                        const ask = id === null ? NaN : Number(id);
                        if (!held.has(ask)) break;
                        held.delete(ask);
                        deps.reply(ask, message.reply && typeof message.reply === 'object' ? message.reply : { action: 'go' });
                        tellHeld();
                        break;
                    }
                    case 'letGo':
                        letGo();
                        deps.changed();
                        break;
                    case 'again':
                        // One frame sends it: the one that made the call.
                        if (message.frame === frame) deps.command({ do: 'again', id: message.ask, request: message.request });
                        break;
                    case 'socket': { // send one by hand, or close with a code
                        const record = id !== null && ring.get(message.id);
                        if (record && record.socket) deps.command({ do: 'socket', message: { id: record.socket, to: message.to, data: message.data, close: message.close, reason: message.reason } });
                        break;
                    }
                    case 'watches':
                        setWatches(message.watches);
                        break;
                    case 'watchesDone':
                        if (watching) { watching.done(); tellWatches(); }
                        break;
                    case 'watchesAgain':
                        if (watching) { watching.clear(); tellWatches(); }
                        break;
                    case 'clear':
                        ring.clear();
                        ringBytes = 0;
                        socketMessages = 0;
                        socketBytes = 0;
                        errors.length = 0;
                        break;
                    default:
                        break; // 'beat'
                }
            });
            deps.changed();
            hello(port);
        }

        function setWatches(list) {
            if (!watching) return;
            watching.set(list);
            deps.command({ do: 'beacons', on: watching.wantsBeacons() });
            // Calls already seen count too, when they were seen from the start.
            for (const record of ring.values()) watching.add(record);
            deps.changed();
            tellWatches();
        }

        // --- Recording (feature 4) ------------------------------------------------------

        function ship(record) {
            const out = full(record);
            return deps.send({
                type: 'recordCall', id: tab.record.id,
                call: {
                    key: record.id, at: out.at, ms: out.ms, method: out.method, url: out.url, requestBody: out.body, status: out.status, statusText: out.statusText,
                    headers: out.headers2, text: out.text, bytes: out.bytes, failed: out.failed, more: out.more, broke: out.broke, pieces: out.pieces, items: out.items, kind: out.kind
                }
            }).catch(() => undefined);
        }

        /** Streams and sockets still open belong to the recording too, with what they have so far. */
        function shipOpen() {
            if (!tab.record) return Promise.resolve();
            const open = Array.from(ring.values()).filter((r) => !r.done && r.at >= (tab.record.since || 0) && (r.items || r.pieces));
            return Promise.all(open.map((r) => ship(r.pieces && r.status === undefined ? Object.assign({}, r, { status: 200, headers2: { 'content-type': 'text/event-stream' } }) : r)));
        }

        // --- The page check (feature 23) ----------------------------------------------------

        let checkQueue = [];
        let checkTimer = null;
        /** Told to the background as it happens: it decides when the page has settled. */
        function checkEvent(event) {
            checkQueue.push(Object.assign({ at: Date.now(), top }, event));
            tellCheck();
        }
        function tellCheck() {
            // Until the first state says which load this is, they wait.
            if (!tab.check || checkTimer !== null || checkQueue.length === 0) return;
            checkTimer = later(() => {
                checkTimer = null;
                const events = checkQueue;
                checkQueue = [];
                deps.send({ type: 'checkEvents', id: tab.check.id, n: tab.check.n, events }).catch(() => undefined);
            }, 40);
        }
        function checkCall(record, detail) {
            if (!tab.check || detail.item || detail.pieces) return;
            if (detail.done === true) {
                checkEvent({ kind: 'done', call: record.id, key: record.key, status: record.status || 0, failed: record.failed, by: record.rule ? record.rule.by || 'rule' : null, refused: !!(record.rule && record.rule.by === 'refused') });
            } else {
                record.key = deps.callKey ? deps.callKey(record.method, record.url, record.body, tab.check.ignore) : `${record.method} ${record.url}`;
                checkEvent({ kind: 'call', call: record.id, key: record.key, what: record.kind, method: record.method, url: record.url });
            }
        }

        // --- Asked by the page's script ------------------------------------------------------

        async function body(id) {
            const known = files.get(id);
            if (known) return known;
            let whole = null;
            let at = 0;
            for (;;) {
                const piece = await deps.send({ type: 'bodyPiece', id, from: at });
                if (!piece || !piece.success) return null;
                const bytes = fromBase64(piece.base64);
                if (whole === null) whole = new Uint8Array(piece.size);
                whole.set(bytes, at);
                at += bytes.length;
                if (at >= piece.size || bytes.length === 0) break;
            }
            files.set(id, whole);
            later(() => files.delete(id), 60000);
            return whole;
        }

        function onAsk(detail) {
            if (!detail || typeof detail !== 'object') return;
            const { id, kind, payload } = detail;
            const done = (promise) => promise.then((result) => deps.reply(id, result), (error) => deps.reply(id, { error: String((error && error.message) || error) }));
            if (kind === 'body') {
                done(body(String(payload && payload.id)).then((bytes) => (bytes ? { bytes: bytes.slice().buffer } : { error: 'The file is missing' })));
            } else if (kind === 'link') {
                const ask = { type: 'linkFetch', ruleId: payload.ruleId, url: payload.url, method: payload.method, headers: payload.headers };
                if (payload.body instanceof ArrayBuffer) ask.body = toBase64(payload.body);
                else if (ArrayBuffer.isView(payload.body)) ask.body = toBase64(payload.body.buffer.slice(payload.body.byteOffset, payload.body.byteOffset + payload.body.byteLength));
                else if (typeof payload.body === 'string') ask.body = toBase64(new TextEncoder().encode(payload.body).buffer);
                if (typeof payload.body === 'string') ask.text = payload.body.slice(0, 1000000);
                done(deps.send(ask).then((r) => (r && r.success
                    ? { status: r.status, statusText: r.statusText, headers: r.headers, bytes: fromBase64(r.base64).buffer, to: r.to }
                    : { error: (r && r.error) || 'Your own server could not be reached', to: r && r.to })));
            } else if (kind === 'hold') {
                hold(id, payload);
            } else if (kind === 'cancel') {
                if (held.delete(id)) tellHeld();
            } else if (kind === 'seen') {
                seen(payload);
            } else if (kind === 'again') {
                const out = Object.assign({}, payload);
                if (out.bytes) out.bytes = toBase64(out.bytes);
                tell({ type: 'again', ask: payload.id, result: out });
            } else if (kind === 'second') {
                tell({ type: 'second', status: payload && payload.status });
            } else if (kind === 'error') {
                pageError(payload);
            } else if (kind === 'count') {
                madeCalls = Number(payload && payload.n) || 0;
            } else if (deps.onOther) {
                deps.onOther(kind, payload);
            }
        }

        // --- Errors on the page, while someone looks (features 23 and 27) ----------------------

        /** Told by the main world: Chrome gives an uncaught error to no other. */
        function pageError(told) {
            if (!told || (local().observe === undefined && !tab.ready)) return;
            const text = (value, most) => String(value === undefined || value === null ? '' : value).slice(0, most);
            errors.push({ at: Number(told.at) || Date.now(), message: text(told.message, 1000) || 'Error', source: text(told.source, 2000), stack: text(told.stack, 4000) });
            if (errors.length > 100) errors.shift();
            tell({ type: 'error', error: errors[errors.length - 1] });
            if (tab.check) checkEvent({ kind: 'error', message: errors[errors.length - 1].message });
        }

        // --- The tag on the page (feature 25) ------------------------------------------------------

        let tagHost = null;
        let changedHere = 0;
        let tagHidden = false;
        function drawTag() {
            const doc = deps.document;
            const wanted = top && tab.tag && !tagHidden;
            if (!wanted) {
                if (tagHost) tagHost.remove();
                tagHost = null;
                return;
            }
            if (!doc.documentElement || !doc.createElement) return;
            if (!tagHost) {
                tagHost = doc.createElement('div');
                tagHost.id = TAG_ID;
                tagHost.setAttribute('role', 'note');
                const root = tagHost.attachShadow({ mode: 'closed' });
                const box = doc.createElement('div');
                box.style.cssText = 'position:fixed;z-index:2147483647;left:12px;bottom:12px;padding:6px 10px;border-radius:6px;'
                    + 'background:#eaf3ff;color:#12324f;border:1px solid #9cc3ec;font:13px/1.3 system-ui,sans-serif;pointer-events:none;max-width:60vw';
                root.appendChild(box);
                tagHost._box = box;
            }
            const name = tab.tag.name ? tab.tag.name + ', ' : 'SpliceTap: ';
            tagHost._box.textContent = `${name}${changedHere} changed`;
            if (tagHost.parentNode !== doc.documentElement) doc.documentElement.appendChild(tagHost);
        }

        return {
            onAsk,
            onPort,
            local,
            frame,
            /** The tab's part of a new state. */
            setTab(next) {
                tab = next || {};
                if (fromStart === null) fromStart = !!(tab.observe || tab.ready || tab.record);
                if (Array.isArray(tab.watches) && watching && JSON.stringify(tab.watches) !== JSON.stringify(watching.list())) setWatches(tab.watches);
                trim();
                drawTag();
                tellCheck();
            },
            recordRest: shipOpen,
            checkEvent,
            changedCall() {
                changedHere++;
                drawTag();
            },
            hideTag(on) {
                tagHidden = on;
                drawTag();
            },
            /** How many calls this frame's page has made. */
            count() {
                deps.command({ do: 'count' });
                return madeCalls;
            },
            /** Everything a bug report takes (feature 27). */
            collect: () => ({ frame, top, url: deps.window.location.href, calls: Array.from(ring.values(), full), errors: errors.slice(), watches: watching ? watching.results() : [] }),
            /** The page goes on without the extension. */
            stop() {
                letGo();
                ports.clear();
                if (tagHost) tagHost.remove();
            }
        };
    }

    const api = { createRelayTools, PORT, toBase64, fromBase64, LIMITS: { RING_CALLS, RING_BYTES, LIST_BODY, HELD_MAX, HELD_MS } };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapRelayTools = api;
})(typeof window !== 'undefined' ? window : globalThis);
