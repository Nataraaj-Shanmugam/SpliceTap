/* global WebSocket, CloseEvent, MessageEvent */
/**
 * SpliceTap: live connections (feature 15, part 2). UMD.
 *
 * A WebSocket the page opens, on a site where "Live connections" is on:
 * messages can be seen, dropped, changed or delayed, one sent by hand, the
 * connection refused or closed with a code, or a script played instead of a
 * server.
 *
 * On every other site `WebSocket` is Chrome's own: nothing here runs until
 * content/live-on.js, registered for the chosen sites only, says so. A socket
 * no rule can touch, once the rules are known, is Chrome's own object too.
 * Any other is a stand-in: a real EventTarget with WebSocket.prototype, whose
 * members answer for it, so instanceof, subclasses, constants, subprotocol
 * and binaryType hold. Its events are made by us: isTrusted is false.
 *
 * Runs in the page's world with injected.js's captured built-ins.
 */
(function (global) {
    'use strict';

    const NativeWebSocket = typeof WebSocket === 'function' ? WebSocket : null;
    const NativeCloseEvent = typeof CloseEvent === 'function' ? CloseEvent : null;
    const NativeMessageEvent = typeof MessageEvent === 'function' ? MessageEvent : null;
    const NativeEvent = typeof Event === 'function' ? Event : null;
    const NativeEventTarget = typeof global.EventTarget === 'function' ? global.EventTarget : null;
    const CONNECTING = 0;
    const OPEN = 1;
    const CLOSING = 2;
    const CLOSED = 3;
    const HANDLERS = ['open', 'message', 'error', 'close'];
    const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

    /**
     * @param {object} h injected.js's helpers:
     *   window, WeakMap ops (weakMap), construct, apply, define, later, URL, baseUrl(),
     *   ready(): Promise that resolves when rules are known (or the wait is over), late(): it was over first,
     *   known(): are they known now, active(): is anything on, rules(url): socket rules
     *   for it, log(rule, url, note), seen: { begin(url, protocols), item(record, item), end(record, fields) } or null,
     *   render(text, message), maskNative(fn, name), utf8Length(text)
     */
    function createSockets(h) {
        const apply = h.apply;
        const later = h.later; // the page's own setTimeout, called plainly
        const define = Object.defineProperty;
        const describe = Object.getOwnPropertyDescriptor;
        const stands = new WeakMap();
        const weakGet = WeakMap.prototype.get;
        const weakSet = WeakMap.prototype.set;
        const standOf = (target) => (target !== null && typeof target === 'object' ? apply(weakGet, stands, [target]) : undefined);
        const nativeProto = NativeWebSocket.prototype;
        // A test tool's WebSocket (Playwright's) has its members one prototype up.
        const member = (name) => {
            for (let at = nativeProto; at !== null && at !== NativeEventTarget.prototype; at = Object.getPrototypeOf(at)) {
                const found = describe(at, name);
                if (found) return found;
            }
            return undefined;
        };
        const add = NativeEventTarget.prototype.addEventListener;
        const dispatchEvent = NativeEventTarget.prototype.dispatchEvent;
        const nativeSend = nativeProto.send;
        const nativeClose = nativeProto.close;
        const nativeGet = {};
        // (A test tool's own WebSocket may hold some of these as plain fields.)
        for (const name of ['readyState', 'bufferedAmount', 'extensions', 'protocol', 'binaryType']) nativeGet[name] = (member(name) || {}).get || function () { return this[name]; };
        const nativeBinarySet = (member('binaryType') || {}).set || function (value) { this.binaryType = value; };
        const stopTimer = typeof clearTimeout === 'function' ? clearTimeout.bind(global) : () => {};
        const byHand = new Map(); // id -> stand-in, for a panel
        let nextId = 0;

        function stand(url, protocols, newTarget) {
            const target = h.construct(NativeEventTarget, [], newTarget);
            const s = {
                target, url, protocols, id: ++nextId, state: CONNECTING, protocol: '', extensions: '', binaryType: 'blob',
                native: null, handlers: {}, timers: [], changes: [], script: null, seen: null, in: [], out: []
            };
            apply(weakSet, stands, [target, s]);
            byHand.set(s.id, s);
            return s;
        }

        const fire = (s, event) => apply(dispatchEvent, s.target, [event]);
        const clock = (s, fn, ms) => {
            const timer = later(() => { if (s.state !== CLOSED) fn(); }, ms);
            s.timers.push(timer);
        };
        const sizeOf = (data) => (typeof data === 'string' ? data.length : data && (data.byteLength || data.size) || 0);

        function told(s, dir, data, note) {
            if (!s.seen) return;
            const item = { dir, at: Date.now() };
            if (typeof data === 'string') item.data = data;
            else item.binary = sizeOf(data);
            if (note) item.note = note;
            h.seen.item(s.seen, item);
        }

        function opened(s, protocol, extensions) {
            if (s.state !== CONNECTING) return;
            s.state = OPEN;
            s.protocol = protocol;
            s.extensions = extensions;
            if (s.seen) h.seen.item(s.seen, { open: true, at: Date.now() });
            fire(s, new NativeEvent('open'));
        }

        function ended(s, code, reason, wasClean, withError) {
            if (s.state === CLOSED) return;
            s.state = CLOSED;
            byHand.delete(s.id);
            for (const timer of s.timers) stopTimer(timer);
            s.timers = [];
            if (s.seen) h.seen.end(s.seen, { code, reason });
            if (withError) fire(s, new NativeEvent('error'));
            fire(s, new NativeCloseEvent('close', { code, reason, wasClean }));
        }

        function deliver(s, data, origin) {
            if (s.state !== OPEN) return;
            told(s, 'in', data);
            fire(s, new NativeMessageEvent('message', { data, origin }));
        }

        /** A message through the change rules of one direction: { data, wait } or null when dropped. */
        function changed(s, from, data) {
            let wait = 0;
            let out = data;
            for (const rule of s.changes) {
                const c = rule.socket;
                if (c.from !== from) continue;
                const text = typeof out === 'string';
                if (typeof c.drop === 'string') {
                    if (text && (c.drop === '' || out.includes(c.drop))) {
                        h.log(rule, s.url, `Message ${from === 'page' ? 'to' : 'from'} the server dropped`);
                        told(s, from === 'page' ? 'out' : 'in', out, 'Dropped');
                        return null;
                    }
                }
                if (text && typeof c.find === 'string' && c.find !== '' && out.includes(c.find)) {
                    out = out.split(c.find).join(c.with === undefined ? '' : c.with);
                    h.log(rule, s.url, `Message ${from === 'page' ? 'to' : 'from'} the server changed`);
                }
                if (c.delay > 0) wait += c.delay;
            }
            return { data: out, wait };
        }

        // Delays keep the order messages came in: one line per direction, each
        // waiting for the one before it.
        function inOrder(s, key, wait, run) {
            const line = s[key];
            const last = line.length > 0 ? line[line.length - 1].at : 0;
            const now = Date.now();
            if (line.length === 0 && wait <= 0) {
                run();
                return;
            }
            line.push({ at: Math.max(now + wait, last), run });
            if (line.length === 1) clock(s, () => drain(s, key), line[0].at - now);
        }
        function drain(s, key) {
            const line = s[key];
            while (line.length > 0 && line[0].at <= Date.now()) {
                const next = line[0].run;
                line.shift();
                next();
                if (s.state === CLOSED) return;
            }
            if (line.length > 0) clock(s, () => drain(s, key), Math.max(1, line[0].at - Date.now()));
        }

        function connect(s) {
            if (s.state === CLOSED) return;
            const native = s.protocols === undefined ? new NativeWebSocket(s.url) : new NativeWebSocket(s.url, s.protocols);
            s.native = native;
            apply(nativeBinarySet, native, [s.binaryType]);
            const on = (type, fn) => apply(add, native, [type, fn]);
            on('open', () => opened(s, apply(nativeGet.protocol, native, []), apply(nativeGet.extensions, native, [])));
            on('message', (event) => {
                const through = changed(s, 'server', event.data);
                if (through) inOrder(s, 'in', through.wait, () => deliver(s, through.data, event.origin));
            });
            on('error', () => { s.failed = true; });
            on('close', (event) => {
                inOrder(s, 'in', 0, () => ended(s, event.code, event.reason, event.wasClean, s.failed === true));
            });
        }

        const originOf = (url) => { try { return new h.URL(url).origin; } catch (e) { return ''; } };

        function play(s, rule) {
            const script = rule.socket;
            const items = script.items || [];
            const timed = items.filter((i) => i.when === undefined);
            const origin = originOf(s.url);
            const wanted = s.protocols === undefined ? '' : (typeof s.protocols === 'string' ? s.protocols : s.protocols[0] || '');
            const say = (item, message) => {
                if (item.close !== undefined) {
                    if (item.close === 1006) ended(s, 1006, '', false, true);
                    else ended(s, item.close, item.reason || '', true, false);
                } else deliver(s, script.raw === true ? item.send : h.render(item.send, message), origin);
            };
            h.log(rule, s.url, 'A script plays instead of the server');
            clock(s, () => {
                opened(s, wanted, '');
                // Each line at its own time from the start, so 50 of them do
                // not drift by the cost of each timer.
                let at = 0;
                const start = Date.now();
                const run = (i, round) => {
                    if (timed.length === 0 || round >= (script.repeat || 1)) return;
                    at += timed[i].wait || 0;
                    clock(s, () => {
                        if (s.state !== OPEN) return;
                        say(timed[i], undefined);
                        run((i + 1) % timed.length, i + 1 === timed.length ? round + 1 : round);
                    }, Math.max(0, start + at - Date.now()));
                };
                run(0, 0);
            }, 0);
            s.answer = (data) => {
                // The first line whose words are in the message, and every
                // line with the same words: one message can get several answers.
                const first = typeof data === 'string' ? items.find((i) => i.when !== undefined && data.includes(i.when)) : undefined;
                if (!first) return;
                let at = 0;
                for (const item of items) {
                    if (item.when !== first.when) continue;
                    at += item.wait || 0;
                    clock(s, () => { if (s.state === OPEN) say(item, data); }, at);
                }
            };
        }

        /** Rules are known: what this socket is. */
        function decide(s, rules) {
            if (s.state === CLOSED || s.state === CLOSING) return;
            const refuse = rules.find((r) => r.socket && r.socket.do === 'refuse');
            const script = rules.find((r) => r.socket && r.socket.do === 'script');
            const first = rules.find((r) => r === refuse || r === script);
            s.changes = rules.filter((r) => r.socket && r.socket.do === 'change');
            if (s.seen && h.seen.rule) for (const rule of first ? [first] : s.changes) h.seen.rule(s.seen, rule);
            if (first && first === refuse) {
                h.log(first, s.url, 'Connection refused');
                clock(s, () => ended(s, 1006, '', false, true), 0);
            } else if (first) {
                s.script = first;
                play(s, first);
            } else connect(s);
        }

        // --- The page's side ----------------------------------------------------------

        const members = {
            url: (s) => s.url,
            readyState: (s) => (s.state === OPEN && s.native && apply(nativeGet.readyState, s.native, []) === CLOSING ? CLOSING : s.state),
            bufferedAmount: (s) => (s.native ? apply(nativeGet.bufferedAmount, s.native, []) : 0),
            extensions: (s) => s.extensions,
            protocol: (s) => s.protocol,
            binaryType: (s) => s.binaryType
        };

        function send(s, data) {
            if (s.state === CONNECTING) {
                throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
            }
            if (s.state !== OPEN) return;
            const kind = typeof data === 'object' && data !== null && (data instanceof ArrayBuffer || ArrayBuffer.isView(data) || (typeof Blob === 'function' && data instanceof Blob));
            const value = kind ? data : `${data}`;
            const through = changed(s, 'page', value);
            if (!through) return;
            told(s, 'out', through.data);
            if (s.script) {
                s.answer(through.data);
                return;
            }
            inOrder(s, 'out', through.wait, () => apply(nativeSend, s.native, [through.data]));
        }

        function close(s, args) {
            const code = args[0];
            const reason = args[1];
            if (code !== undefined) {
                const n = Math.trunc(Number(code)) || 0;
                if (n !== 1000 && (n < 3000 || n > 4999)) {
                    throw new DOMException(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${n} is neither.`, 'InvalidAccessError');
                }
            }
            if (reason !== undefined && h.utf8Length(`${reason}`) > 123) {
                throw new DOMException("Failed to execute 'close' on 'WebSocket': The message must not be greater than 123 bytes.", 'SyntaxError');
            }
            if (s.state === CLOSING || s.state === CLOSED) return;
            const before = s.state;
            s.state = CLOSING;
            if (s.native) {
                apply(nativeClose, s.native, args);
                return;
            }
            // Never connected, or a script: nobody else will say it closed.
            const failed = before === CONNECTING;
            const timer = later(() => ended(s, failed ? 1006 : (code === undefined ? 1005 : Number(code)), failed ? '' : (reason === undefined ? '' : `${reason}`), !failed, failed), 0);
            s.timers.push(timer);
        }

        // WebSocket.prototype's own members, answering for a stand-in too.
        let hooked = false;
        function hook() {
            if (hooked) return;
            hooked = true;
            for (const name of Object.keys(members)) {
                // (And some of them as plain fields of each socket.)
                const original = member(name) || { get: undefined, enumerable: true };
                if (!original.get && 'value' in original) continue;
                const accessor = {
                    get() {
                        const s = standOf(this);
                        return s ? members[name](s) : original.get ? apply(original.get, this, []) : undefined;
                    },
                    set(value) {
                        const s = standOf(this);
                        if (!s) { if (original.set) apply(original.set, this, [value]); else define(this, name, { value, writable: true, enumerable: true, configurable: true }); } else if (value === 'blob' || value === 'arraybuffer') {
                            s.binaryType = value;
                            if (s.native) apply(nativeBinarySet, s.native, [value]);
                        }
                    }
                };
                h.maskNative(accessor.get, 'get ' + name);
                if (original.set) h.maskNative(accessor.set, 'set ' + name);
                define(nativeProto, name, { get: accessor.get, set: original.set || !original.get ? accessor.set : undefined, enumerable: original.enumerable, configurable: true });
            }
            for (const type of HANDLERS) {
                const original = member('on' + type);
                if (!original || !original.get) continue;
                const accessor = {
                    get() {
                        const s = standOf(this);
                        return s ? s.handlers[type] || null : apply(original.get, this, []);
                    },
                    set(value) {
                        const s = standOf(this);
                        if (!s) {
                            apply(original.set, this, [value]);
                            return;
                        }
                        const had = Object.prototype.hasOwnProperty.call(s.handlers, type);
                        s.handlers[type] = typeof value === 'function' ? value : null;
                        if (!had) apply(add, s.target, [type, (event) => { if (s.handlers[type]) apply(s.handlers[type], s.target, [event]); }]);
                    }
                };
                h.maskNative(accessor.get, 'get on' + type);
                h.maskNative(accessor.set, 'set on' + type);
                define(nativeProto, 'on' + type, { get: accessor.get, set: accessor.set, enumerable: original.enumerable, configurable: true });
            }
            const methods = ({
                send(data) {
                    const s = standOf(this);
                    if (!s) return apply(nativeSend, this, arguments);
                    if (arguments.length === 0) throw new TypeError("Failed to execute 'send' on 'WebSocket': 1 argument required, but only 0 present.");
                    send(s, data);
                    return undefined;
                },
                close() {
                    const s = standOf(this);
                    if (!s) return apply(nativeClose, this, arguments);
                    close(s, arguments);
                    return undefined;
                }
            });
            for (const name of ['send', 'close']) {
                h.maskNative(methods[name], name);
                define(nativeProto, name, { value: methods[name], writable: true, enumerable: true, configurable: true });
            }
        }

        /** Would Chrome refuse these arguments? Then Chrome is asked, and throws its own error. */
        function refused(args) {
            if (args.length === 0) return true;
            let url;
            try { url = new h.URL(`${args[0]}`, h.baseUrl()); } catch (e) { return true; }
            if (!/^(?:wss?|https?):$/.test(url.protocol) || url.hash !== '') return true;
            const list = args[1] === undefined ? [] : (typeof args[1] === 'string' ? [args[1]] : Array.from(args[1]));
            return list.some((p, i) => !TOKEN.test(`${p}`) || list.indexOf(p) !== i);
        }

        const Wrapper = function WebSocket(url) {
            if (new.target === undefined) {
                throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
            }
            const args = arguments;
            const native = () => h.construct(NativeWebSocket, args, new.target);
            if (refused(args)) return native();
            const parsed = new h.URL(`${url}`, h.baseUrl());
            if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
            if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
            const address = parsed.href;
            const watched = h.seen.on();
            if (h.known()) {
                const rules = h.active() ? h.rules(address) : [];
                if (rules.length === 0 && !watched) return native();
            }
            hook();
            const protocols = args[1] === undefined || typeof args[1] === 'string' ? args[1] : Array.from(args[1], (p) => `${p}`);
            const s = stand(address, protocols, new.target);
            const go = () => {
                const late = h.late && h.late();
                if (h.seen.on()) s.seen = h.seen.begin(address, s.id, late ? 'Connected before the rules arrived' : undefined);
                decide(s, h.active() && !late ? h.rules(address) : []);
            };
            if (h.known()) go();
            else h.ready().then(go);
            return s.target;
        };

        return {
            install() {
                h.maskNative(Wrapper, 'WebSocket');
                define(Wrapper, 'length', { value: 1, configurable: true });
                define(Wrapper, 'prototype', { value: nativeProto, writable: false });
                try { define(nativeProto, 'constructor', { value: Wrapper, writable: true, enumerable: false, configurable: true }); } catch (e) { /* frozen */ }
                try { Object.setPrototypeOf(Wrapper, Object.getPrototypeOf(NativeWebSocket)); } catch (e) { /* as it is */ }
                ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach((name, i) => define(Wrapper, name, { value: i, writable: false, enumerable: true, configurable: false }));
                h.window.WebSocket = Wrapper;
            },
            /** From a panel: send one by hand, or close with a code. */
            hand(command) {
                const s = byHand.get(command.id);
                if (!s || s.state !== OPEN) return false;
                if (command.close !== undefined) {
                    const code = Number(command.close) || 1000;
                    ended(s, code, command.reason || '', code !== 1006, code === 1006);
                    if (s.native) apply(nativeClose, s.native, []);
                } else if (command.to === 'server') {
                    told(s, 'out', command.data, 'Sent by hand');
                    if (s.native) apply(nativeSend, s.native, [command.data]);
                    else if (s.answer) s.answer(command.data);
                } else {
                    if (s.seen) h.seen.item(s.seen, { dir: 'in', at: Date.now(), data: command.data, note: 'Sent by hand' });
                    fire(s, new NativeMessageEvent('message', { data: command.data, origin: originOf(s.url) }));
                }
                return true;
            }
        };
    }

    const api = { createSockets, available: !!(NativeWebSocket && NativeCloseEvent && NativeMessageEvent && NativeEventTarget) };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.SpliceTapLive = api;
})(typeof window !== 'undefined' ? window : globalThis);
