import type { BrowserContext, Page } from 'playwright-core';

export interface SpliceOptions {
    /** A scenario of the file, by name. Without one, the rules that are on act. */
    scenario?: string;
    /** An environment of the file, by name. Without one, the first. */
    environment?: string;
    /** Values for this run, in place of the file's: { host: 'localhost:3000' }. */
    values?: Record<string, string | number>;
    /** Let the file's own code run in the page. Off unless you say so. */
    allowCode?: boolean;
    /** Used for links to your own server. */
    fetch?: typeof fetch;
}

export interface Call {
    method: string;
    url: string;
    status: number;
    ms?: number;
    failed?: string;
    requestHeaders: Record<string, string>;
    requestBody?: string;
    headers: Record<string, string>;
    body?: string;
    /** The rule that answered or changed it, by name. */
    rule: string | null;
}

export interface WatchResult {
    id: string;
    name: string;
    state: 'ok' | 'bad' | 'waiting';
    lines: { text: string; state: 'ok' | 'bad' | 'waiting'; detail: string }[];
    note: string;
}

export interface Splice {
    /** Another scenario from here on, or none. */
    use(scenario: string | null): Promise<void>;
    useEnvironment(name: string): Promise<void>;
    calls(filter?: string | RegExp | ((call: Call) => boolean)): Call[];
    rulesUsed(): { used: { name: string; times: number }[]; unused: string[] };
    watches(): WatchResult[];
    /** Throws, naming each check of the file that does not hold. */
    expectWatches(): void;
    notes(): string[];
    stop(): Promise<void>;
}

/** Call it before the page is opened. */
export function splice(target: Page | BrowserContext, file: string | object, options?: SpliceOptions): Promise<Splice>;

export interface CheckOptions extends SpliceOptions {
    /** Walks to the page to check. */
    reach?: (page: Page) => Promise<unknown>;
    /** A SpliceTap file whose rules act while the page is recorded. */
    file?: string | object;
    /** What to try: '500', '404', 'offline', 'slow', 'empty' and the others of the failures menu. */
    states?: string[];
    /** Which calls. Without it, those the extension ticks: reads of your own site. */
    calls?: (row: { method: string; url: string; name: string; why: string }) => boolean;
    /** Areas that change by themselves. Without it, all that were found. */
    ignore?: string[];
    /** Selectors covered in the pictures. */
    covers?: string[];
    /** Throw when a case shows one of these clues; true for any clue. */
    failOn?: true | (string | RegExp)[];
    onProgress?: (progress: { done: number; of: number }) => void;
}

export interface CheckedCase {
    call: string;
    state: string;
    word: 'Look here' | 'Nothing noticed' | 'Could not run';
    clues: string[];
    notes: string[];
    picture: Buffer | null;
}

export function checkPage(page: Page, options?: CheckOptions): Promise<{ cases: CheckedCase[]; changes: { at: string; was: string; now: string }[]; page: { title: string; url: string } }>;
