/**
 * SpliceTap body store: files, big answers, named recordings and saved checks
 * (features 4, 16, 23 and 34).
 *
 * chrome.storage.local is read whole on every worker start, so what is big
 * lives in IndexedDB instead. A body is kept under its SHA-256, once, however
 * many rules, recordings and backups use it.
 *
 * Everything goes through a small backend ({ get, put, remove, list }), so
 * unit tests and the test helper can run it on a Map.
 */

export const KINDS = ['bodies', 'recordings', 'checks', 'pictures', 'handles']; // handles: linked files (feature 29)
const DB_NAME = 'splicetap-bodies';
const DB_VERSION = 2;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
export function hexOf(bytes) {
    let out = '';
    for (const byte of bytes) out += HEX[byte];
    return out;
}

/** The bytes of text, an ArrayBuffer or a view, as a Uint8Array. */
export function bytesOf(data) {
    if (typeof data === 'string') return new TextEncoder().encode(data);
    if (data instanceof Uint8Array) return data;
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return new Uint8Array(data);
}

export async function sha256(data) {
    return hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', bytesOf(data))));
}

/** Bytes as base64, in pieces small enough for String.fromCharCode. */
export function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
}

export function fromBase64(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/** A backend on Maps: tests, and a browser that refuses IndexedDB. */
export function memoryBackend() {
    const stores = new Map(KINDS.map((kind) => [kind, new Map()]));
    return {
        async get(kind, id) { return stores.get(kind).get(id); },
        async put(kind, value) { stores.get(kind).set(value.id, value); },
        async remove(kind, ids) { ids.forEach((id) => stores.get(kind).delete(id)); },
        async list(kind, pick) { return Array.from(stores.get(kind).values(), (value) => (pick ? pick(value) : value)); },
        async clear() { stores.forEach((store) => store.clear()); }
    };
}

export function indexedDbBackend(factory) {
    let opening = null;
    const open = () => {
        if (!opening) {
            opening = new Promise((resolve, reject) => {
                const request = factory.open(DB_NAME, DB_VERSION);
                request.onupgradeneeded = () => {
                    for (const kind of KINDS) {
                        if (!request.result.objectStoreNames.contains(kind)) request.result.createObjectStore(kind, { keyPath: 'id' });
                    }
                };
                request.onsuccess = () => {
                    // Another page upgrading, or "Clear site data": open again next time.
                    request.result.onversionchange = () => { request.result.close(); opening = null; };
                    request.result.onclose = () => { opening = null; };
                    resolve(request.result);
                };
                request.onerror = () => { opening = null; reject(request.error); };
                request.onblocked = () => { opening = null; reject(new Error('The file store is in use by an older SpliceTap page')); };
            });
        }
        return opening;
    };
    const run = async (kinds, mode, work) => {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(kinds, mode);
            let result;
            // Resolved on completion, never on the request alone: a full disk
            // aborts the transaction after the request succeeded.
            tx.oncomplete = () => resolve(result);
            tx.onabort = tx.onerror = () => reject(tx.error || new Error('The file could not be stored'));
            work(tx, (value) => { result = value; });
        });
    };
    return {
        get: (kind, id) => run([kind], 'readonly', (tx, done) => {
            const request = tx.objectStore(kind).get(id);
            request.onsuccess = () => done(request.result);
        }),
        put: (kind, value) => run([kind], 'readwrite', (tx) => { tx.objectStore(kind).put(value); }),
        remove: (kind, ids) => run([kind], 'readwrite', (tx) => { ids.forEach((id) => tx.objectStore(kind).delete(id)); }),
        // One at a time, so listing 200 MB of bodies does not hold them all.
        list: (kind, pick) => run([kind], 'readonly', (tx, done) => {
            const out = [];
            const request = tx.objectStore(kind).openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return done(out);
                out.push(pick ? pick(cursor.value) : cursor.value);
                cursor.continue();
            };
        }),
        clear: () => run(KINDS, 'readwrite', (tx) => { KINDS.forEach((kind) => tx.objectStore(kind).clear()); })
    };
}

const YOUNG = 60 * 60 * 1000;
const sizeOfThing = (value) => (typeof value.size === 'number' ? value.size : JSON.stringify(value).length);

export class BodyStore {
    constructor(backend) {
        this.backend = backend || (typeof indexedDB !== 'undefined' ? indexedDbBackend(indexedDB) : memoryBackend());
        this.last = null; // the body served last: a big one is asked for in pieces
    }

    /** Keep bytes (or text). Returns { id, size }; the same bytes are kept once. */
    async put(data) {
        const bytes = bytesOf(data);
        const id = await sha256(bytes);
        const had = await this.backend.get('bodies', id);
        if (!had) {
            await this.backend.put('bodies', {
                id, size: bytes.length, at: Date.now(), bytes: bytes.slice().buffer
            });
        } else if (Date.now() - (had.at || 0) > 60000) await this.backend.put('bodies', Object.assign(had, { at: Date.now() })); // picked again: young again
        return { id, size: bytes.length };
    }

    /** The bytes of a body, or null when it is gone or damaged. */
    async get(id) {
        if (this.last && this.last.id === id) return this.last.bytes;
        let found = null;
        try {
            found = await this.backend.get('bodies', id);
        } catch (error) {
            return null;
        }
        if (!found || !found.bytes) return null;
        const bytes = new Uint8Array(found.bytes);
        this.last = { id, bytes };
        clearTimeout(this.lastTimer);
        this.lastTimer = setTimeout(() => { this.last = null; }, 10000);
        if (this.lastTimer && this.lastTimer.unref) this.lastTimer.unref();
        return bytes;
    }

    async text(id) {
        const bytes = await this.get(id);
        return bytes === null ? null : new TextDecoder().decode(bytes);
    }

    /** { size, base64 } of one piece, or null. */
    async piece(id, from, length) {
        const bytes = await this.get(id);
        if (bytes === null) return null;
        return { size: bytes.length, base64: toBase64(bytes.subarray(from, from + length)) };
    }

    async has(id) { return !!(await this.backend.get('bodies', id)); }

    save(kind, value) { return this.backend.put(kind, value); }
    load(kind, id) { return this.backend.get(kind, id); }
    remove(kind, ids) { return this.backend.remove(kind, Array.isArray(ids) ? ids : [ids]); }
    clear() { this.last = null; return this.backend.clear(); }

    /** What is stored, without the bytes: [{ id, size, at, ...shown }]. */
    async list(kind, shown) {
        const pick = (value) => Object.assign({ id: value.id, size: sizeOfThing(value), at: value.at }, shown ? shown(value) : null);
        return this.backend.list(kind, pick);
    }

    /** Remove every body `used` (a Set of ids) does not name and that is over an hour old: a file is picked before its rule is saved. */
    async sweep(used) {
        const all = await this.list('bodies');
        const gone = all.filter((b) => !used.has(b.id) && Date.now() - (b.at || 0) > YOUNG).map((b) => b.id);
        if (gone.length > 0) await this.remove('bodies', gone);
        return gone.length;
    }
}
