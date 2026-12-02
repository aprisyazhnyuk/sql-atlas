/* Runs only inside a browser worker. Runtime resources arrive with this document. */
'use strict';
let atlasRuntime;
const ATLAS_RUNTIME_URL = 'https://sql-atlas.invalid/runtime/';
async function atlasInitialize(resources) {
    const files = new Map([
        [ATLAS_RUNTIME_URL + 'pyodide.asm.wasm', [resources.wasm, 'application/wasm']],
        [ATLAS_RUNTIME_URL + 'python_stdlib.zip', [resources.stdlib, 'application/zip']],
    ]);
    // These are virtual resources, not network requests. No URL reaches the network.
    self.fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const file = files.get(url);
        if (!file)
            throw new Error('Network access is disabled in SQL Atlas.');
        return new Response(file[0], { headers: { 'Content-Type': file[1] } });
    };
    self.postMessage({ progress: 'Starting the SQL analyzer…' });
    const py = await loadPyodide({
        indexURL: ATLAS_RUNTIME_URL, stdLibURL: ATLAS_RUNTIME_URL + 'python_stdlib.zip',
        lockFileContents: resources.lock, packageBaseUrl: ATLAS_RUNTIME_URL,
        stdout: () => { }, stderr: message => self.postMessage({ diagnostic: String(message) }),
    });
    py.unpackArchive(resources.python, 'zip', { extractDir: '/home/pyodide/atlas' });
    py.runPython(`
import sys, os
os.chdir('/home/pyodide/atlas')
sys.path.insert(0, '/home/pyodide/atlas')
from lineage.browser_bridge import dispatch
`);
    files.clear();
    return py;
}
self.onmessage = async (event) => {
    const message = event.data;
    try {
        if (message.type === 'initialize') {
            atlasRuntime = atlasInitialize(message.resources);
            await atlasRuntime;
            self.postMessage({ id: message.id, result: { ready: true } });
            return;
        }
        const py = await atlasRuntime;
        if (!py)
            throw new Error('The SQL analyzer is still starting.');
        self.postMessage({ progress: 'Validating SQL and recalculating dependencies…' });
        py.globals.set('_atlas_request_json', JSON.stringify(message.request));
        const result = py.runPython('dispatch(_atlas_request_json)');
        const parsed = JSON.parse(result);
        self.postMessage(parsed.error ? { id: message.id, error: parsed.error } : { id: message.id, result: parsed });
    }
    catch (error) {
        self.postMessage({ id: message.id, error: String(error.message || error) });
    }
};
