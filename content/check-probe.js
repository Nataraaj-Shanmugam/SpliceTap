/* global NodeFilter */
/**
 * SpliceTap: reading a page for the page check (feature 23), in the extension's
 * own world of the tab being checked and in no other. Put there for each load
 * by service_worker/sweep.js; the page cannot see it.
 */
(function () {
    'use strict';
    if (window.__spliceTapProbe) return;

    const LOADING = /^(?:loading|please wait|fetching|just a moment)\b|\bloading(?:\.{2,}|…)/i;
    const LOADING_CLASS = /(?:^|[-_ ])(?:spinner|loading|loader|skeleton|shimmer|progress)(?:$|[-_ ])/i;
    const ODD = [/\bundefined\b/, /\bNaN\b/, /\[object [A-Z][A-Za-z]*\]/, /\bat [\w$.<>]+ \(?https?:\/\/[^\s)]+:\d+:\d+\)?/, /\b(?:Type|Reference|Syntax|Range)Error: /];
    const MARK = '__splicetap_off__';

    function visible(el) {
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
    }

    /** Where an element is, the same way in every load. */
    function place(el) {
        const parts = [];
        for (let at = el; at && at.nodeType === 1 && at !== document.documentElement && parts.length < 12; at = at.parentElement) {
            if (at.id && !/\d{3,}/.test(at.id)) { parts.unshift('#' + at.id); break; }
            let n = 1;
            for (let s = at.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === at.tagName) n++;
            parts.unshift(at.tagName.toLowerCase() + (n > 1 ? `:${n}` : ''));
        }
        return parts.join('>');
    }

    function read() {
        const root = document.body || document.documentElement;
        const blocks = [];
        const loading = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const seen = new Map();
        let length = 0;
        for (let node = walker.nextNode(); node && blocks.length < 3000 && length < 300000; node = walker.nextNode()) {
            const text = node.nodeValue.replace(/\s+/g, ' ').trim();
            const el = node.parentElement;
            if (text === '' || !el || /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TEXTAREA)$/.test(el.tagName) || !visible(el)) continue;
            length += text.length;
            const at = place(el);
            const had = seen.get(at);
            if (had) had.text += ' ' + text;
            else {
                const block = { at, text };
                seen.set(at, block);
                blocks.push(block);
            }
            if (LOADING.test(text) && loading.length < 10) loading.push(text.slice(0, 80));
        }
        for (const el of root.querySelectorAll('[aria-busy="true"], progress:not([value]), [role="progressbar"]:not([aria-valuenow]), [class*="spin" i], [class*="load" i], [class*="skeleton" i], [class*="shimmer" i]')) {
            if (loading.length >= 10) break;
            const named = el.getAttribute('aria-busy') === 'true' || el.tagName === 'PROGRESS' || el.getAttribute('role') === 'progressbar' || LOADING_CLASS.test(String(el.getAttribute('class') || ''));
            if (named && visible(el)) loading.push((el.getAttribute('aria-label') || el.getAttribute('class') || el.tagName).slice(0, 80));
        }
        const list = (selector) => Array.from(root.querySelectorAll(selector)).filter(visible).map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300)).filter(Boolean).slice(0, 100);
        const text = blocks.map((b) => b.text).join(' ');
        const odd = [];
        for (const pattern of ODD) for (const b of blocks) if (pattern.test(b.text) && odd.length < 5) { odd.push(b.text.slice(0, 200)); break; }
        const hosts = new Set();
        for (const img of document.images) {
            if (!visible(img) || !img.currentSrc || !/^https?:/.test(img.currentSrc) || img.naturalWidth < 3) continue;
            try { hosts.add(new URL(img.currentSrc).hostname); } catch (e) { /* no host */ }
        }
        return {
            url: window.location.href, title: document.title, text, blocks, headings: list('h1,h2,h3,[role="heading"]'), alerts: list('[role="alert"],[role="alertdialog"],[aria-live="assertive"]'),
            loading: Array.from(new Set(loading)), odd, height: document.documentElement.scrollHeight, view: window.innerHeight, scrollY: window.scrollY, imageHosts: Array.from(hosts),
            visible: document.visibilityState === 'visible', worker: !!(window.navigator.serviceWorker && window.navigator.serviceWorker.controller), ready: document.readyState
        };
    }

    function entries(area) {
        const out = {};
        for (let i = 0; i < area.length; i++) {
            const key = area.key(i);
            if (key !== MARK) out[key] = area.getItem(key);
        }
        return out;
    }
    const stored = () => { try { return { local: entries(window.localStorage), session: entries(window.sessionStorage) }; } catch (e) { return null; } };

    /** As this page leaves, its stored data goes back to `was`. */
    let putBack = null;
    function restoreOnLeave(was) {
        if (putBack) window.removeEventListener('pagehide', putBack, true);
        putBack = () => {
            try {
                for (const [area, items] of [[window.localStorage, was.local], [window.sessionStorage, was.session]]) {
                    for (const key of Object.keys(entries(area))) if (!Object.prototype.hasOwnProperty.call(items, key)) area.removeItem(key);
                    for (const [key, value] of Object.entries(items)) if (area.getItem(key) !== value) area.setItem(key, value);
                }
            } catch (e) { /* the next load is compared and says so */ }
        };
        window.addEventListener('pagehide', putBack, true);
        return true;
    }

    /** Cover password fields, and the parts the person picked, for a picture. */
    let covers = [];
    function cover(selectors) {
        uncover();
        const found = new Set();
        for (const selector of ['input[type="password"]'].concat(selectors || [])) {
            try { document.querySelectorAll(selector).forEach((el) => found.add(el)); } catch (e) { /* not a selector: the others still count */ }
        }
        for (const el of found) {
            if (!visible(el)) continue;
            const box = el.getBoundingClientRect();
            const div = document.createElement('div');
            div.style.cssText = `position:fixed!important;z-index:2147483647!important;background:#8a94a3!important;left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;pointer-events:none`;
            document.documentElement.appendChild(div);
            covers.push(div);
        }
        return covers.length;
    }
    function uncover() {
        for (const div of covers) div.remove();
        covers = [];
    }

    window.__spliceTapProbe = { read, stored, restoreOnLeave, cover, uncover, sizes: () => ({ page: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0), screen: window.innerHeight }), scroll: (y) => { window.scrollTo({ top: y, behavior: 'instant' }); return window.scrollY; } };
})();
