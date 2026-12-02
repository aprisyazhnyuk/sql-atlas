/* Browser-only project storage and worker client. No server, CDN, or native process. */
(() => {
    'use strict';
    const clone = value => JSON.parse(JSON.stringify(value));
    const projectScript = document.getElementById('atlas-offline-project');
    const embedded = JSON.parse(projectScript.textContent);
    const workspaceId = projectScript.dataset.workspaceId;
    const storageKey = 'workspace:' + (workspaceId || embedded.id);
    const fallbackKey = 'sqlatlas-offline:' + storageKey;
    let project = clone(embedded), database = null, storage = 'memory', worker = null, workerReady = null;
    let sequence = 0, queue = Promise.resolve();
    const waiting = new Map();
    function status(text, failed = false) {
        const node = document.getElementById('save-status');
        if (node) {
            node.textContent = text;
            node.classList.toggle('failed', failed);
            node.title = text;
        }
    }
    function payload(extra = {}) {
        return { id: project.id, name: project.name, model: clone(project.snapshot),
            draft_links: clone(project.draft_links || []), view: clone(project.view || {}),
            saved_at: project.saved_at, ...extra };
    }
    function openDatabase() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open('sql-atlas-offline', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('projects');
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
            req.onblocked = () => reject(new Error('Browser storage is busy.'));
        });
    }
    function dbRead(key) {
        return new Promise((resolve, reject) => {
            const tx = database.transaction('projects', 'readonly'), request = tx.objectStore('projects').get(key);
            tx.oncomplete = () => resolve(request.result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Reading the project was interrupted.'));
        });
    }
    function dbWrite(candidate, previous) {
        return new Promise((resolve, reject) => {
            const tx = database.transaction('projects', 'readwrite'), store = tx.objectStore('projects');
            if (previous)
                store.put(previous, storageKey + ':previous');
            store.put(candidate, storageKey);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Saving was interrupted.'));
        });
    }
    const ready = (async () => {
        let cached = null, fallback = null;
        try {
            fallback = JSON.parse(localStorage.getItem(fallbackKey) || 'null');
        }
        catch (_) { }
        try {
            database = await openDatabase();
            cached = await dbRead(storageKey);
            storage = 'indexeddb';
        }
        catch (_) {
            try {
                localStorage.setItem(fallbackKey + ':probe', '1');
                localStorage.removeItem(fallbackKey + ':probe');
                storage = 'localStorage';
            }
            catch (_) { }
        }
        for (const candidate of [cached, fallback]) {
            if (candidate?.format_version === 1 && candidate.snapshot && Array.isArray(candidate.definitions) &&
                Date.parse(candidate.saved_at || 0) > Date.parse(project.saved_at || 0))
                project = candidate;
        }
        return payload();
    })();
    async function persist(candidate, previous) {
        candidate = clone(candidate);
        candidate.saved_at = new Date().toISOString();
        if (storage === 'indexeddb') {
            try {
                await dbWrite(candidate, previous);
            }
            catch (_) {
                storage = 'localStorage';
            }
        }
        if (storage === 'localStorage') {
            try {
                if (previous)
                    localStorage.setItem(fallbackKey + ':previous', JSON.stringify(previous));
                localStorage.setItem(fallbackKey, JSON.stringify(candidate));
            }
            catch (_) {
                storage = 'memory';
            }
        }
        project = candidate;
        return { saved_at: project.saved_at, persistent: storage !== 'memory' };
    }
    function bytes(id) { return Uint8Array.from(atob(document.getElementById(id).textContent.trim()), c => c.charCodeAt(0)); }
    function text(id) { return new TextDecoder().decode(bytes(id)); }
    function send(message, transfer = [], timeout = 0) {
        const id = ++sequence;
        return new Promise((resolve, reject) => {
            const timer = timeout ? setTimeout(() => { waiting.delete(id); reject(new Error('The SQL analyzer did not start within one minute. Your browser may restrict WebAssembly or background tasks. You can still view the saved graph.')); }, timeout) : null;
            waiting.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
            worker.postMessage({ ...message, id }, transfer);
        });
    }
    async function engine() {
        if (workerReady)
            return workerReady;
        if (typeof WebAssembly !== 'object' || typeof Worker !== 'function')
            throw new Error('Analyzing SQL requires a browser with WebAssembly and Web Workers. The saved graph remains available for viewing.');
        status('Starting the SQL analyzer…');
        const blob = new Blob([text('atlas-runtime-loader'), '\n', text('atlas-runtime-module'), '\n', text('atlas-worker')], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        worker = new Worker(url);
        worker.onmessage = event => {
            const message = event.data;
            if (message.progress) {
                status(message.progress);
                return;
            }
            if (message.diagnostic) {
                console.warn(message.diagnostic);
                return;
            }
            const pending = waiting.get(message.id);
            if (!pending)
                return;
            waiting.delete(message.id);
            if (message.error)
                pending.reject(new Error(message.error));
            else
                pending.resolve(message.result);
        };
        worker.onerror = event => {
            for (const pending of waiting.values())
                pending.reject(new Error(event.message || 'The browser could not start the SQL analyzer.'));
            waiting.clear();
            worker.terminate();
            worker = null;
            workerReady = null;
        };
        const wasm = bytes('atlas-runtime-wasm'), stdlib = bytes('atlas-runtime-stdlib'), python = bytes('atlas-python');
        workerReady = send({ type: 'initialize', resources: { wasm, stdlib, python, lock: JSON.parse(text('atlas-runtime-lock')) } }, [wasm.buffer, stdlib.buffer, python.buffer], 60000)
            .catch(error => { worker?.terminate(); worker = null; workerReady = null; throw error; })
            .finally(() => URL.revokeObjectURL(url));
        return workerReady;
    }
    async function perform(path, body) {
        await ready;
        if (path === '/api/project')
            return payload();
        if (path === '/api/export')
            return clone(project);
        if (path === '/api/view') {
            const candidate = clone(project);
            candidate.view = clone(body.view);
            if (candidate.snapshot.objects.some(o => o.id === body.view.root))
                candidate.root = candidate.snapshot.root = body.view.root;
            return persist(candidate);
        }
        await engine();
        try {
            const result = await send({ request: { path, body, project: clone(project) } });
            if ('preview' in result)
                return result.preview;
            await persist(result.project, path === '/api/open' || path === '/api/new' ? project : null);
            if (path === '/api/import')
                return payload({ imported: result.payload.imported, import_summary: result.payload.import_summary });
            return payload();
        }
        finally {
            status(storage === 'memory' ? 'Download the project to save it' : 'Saved in browser', storage === 'memory');
        }
    }
    const adapter = {
        workspaceId,
        request(path, body) {
            const result = queue.catch(() => { }).then(() => perform(path, body));
            queue = result;
            return result;
        },
        get persistent() { return storage !== 'memory'; },
        async html() {
            await queue.catch(() => { });
            await ready;
            const root = document.documentElement.cloneNode(true);
            const copy = root.querySelector('#atlas-offline-project');
            // each portable copy has its own autosave and keeps the project id
            copy.dataset.workspaceId = crypto.randomUUID();
            copy.textContent = JSON.stringify(project).replace(/</g, '\\u003c');
            root.querySelectorAll('dialog').forEach(node => node.removeAttribute('open'));
            root.querySelector('#toast').hidden = true;
            root.querySelector('#export-menu').hidden = true;
            root.querySelector('#download-result')?.remove();
            return '<!doctype html>\n' + root.outerHTML;
        },
        get project() { return clone(project); },
    };
    window.SQLAtlasLocal = adapter;
    window.LINEAGE_READONLY = false;
    document.getElementById('save-project').textContent = 'Save project';
    document.getElementById('export-html').textContent = 'Editor with current project (.html)';
    document.getElementById('offline-help-button').onclick = () => { document.getElementById('export-menu').hidden = true; document.getElementById('offline-help-dialog').showModal(); };
    document.querySelector('.catalog-footer small').textContent = 'SQL analysis in your browser · no server';
})();
