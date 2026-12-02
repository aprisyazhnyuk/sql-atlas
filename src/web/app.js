/* SQL Atlas: no CDN, no third-party browser dependencies. */
(() => {
    'use strict';
    const $ = id => document.getElementById(id);
    const norm = s => String(s || '').toLocaleLowerCase('ru');
    const escape = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const short = id => objects.get(id)?.name.split('.').slice(2).join('.') || id;
    const databaseName = obj => obj.name.split('.')[0];
    const sourceLabel = id => nameCounts.get(norm(short(id))) > 1 ? objects.get(id).name : short(id);
    const countLabel = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
    const ns = 'http://www.w3.org/2000/svg';
    const W = 236, GAPX = 310, GAPY = 28, PORT_GAP = 14;
    let graphCards = new Map(), renderedPositions, nameCounts;
    let payload, model, objects, state, trace, graphNodes = [], positions = {}, activePanel = 'fields';
    let catalogKind = 'all', importFiles = [], saveTimer, saveQueue = Promise.resolve(), toastTimer, gesture, dirtyLayout = false;
    let editorObject = null, editorDrafts = {}, selectedEdge = null, renderFrame;
    let lastDownloadUrl = null;
    let removal = null;
    let draftEditor, drawing = null, draftLinks = [], objectFlows = [], plannedInputs = new Map();
    const readonly = !!window.LINEAGE_READONLY;
    const offline = !!window.SQLAtlasLocal;
    function toast(message, error = false) {
        $('toast').textContent = message;
        $('toast').classList.toggle('error', error);
        $('toast').hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => $('toast').hidden = true, error ? 8000 : 3400);
    }
    async function api(path, body) {
        if (offline)
            return window.SQLAtlasLocal.request(path, body);
        const response = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const result = await response.json();
        if (!response.ok)
            throw new Error(result.error || 'Request failed');
        return result;
    }
    function defaults() {
        return { graphMode: 'focused', overviewFocus: null, root: model.root, field: '', focus: null, only: false, conditions: true, rows: false, direction: 'both', positions: {}, camera: null, collapsed: [], wide: false, inspector: window.innerWidth > 1000 };
    }
    function inspectedObject() {
        return objects.get(state.graphMode === 'all' ? state.overviewFocus : state.focus || state.root);
    }
    function setField(name) {
        state.field = name;
        if (name) state.lastColumn = { root: state.root, name };
    }
    function localKey(kind) {
        const workspace = window.SQLAtlasLocal?.workspaceId;
        return `sqlatlas-${kind}-${workspace ? workspace + ':' : ''}${payload.id}`;
    }
    function columnKey(id, column) {
        return id + '\0' + norm(column);
    }
    function indexColumns(edges) {
        const byTarget = new Map();
        for (const edge of edges) {
            const key = columnKey(edge.target, edge.target_column);
            if (!byTarget.has(key)) byTarget.set(key, []);
            byTarget.get(key).push(edge);
        }
        return byTarget;
    }
    function loadDraftLinks(links) {
        if (!links.length) {
            draftLinks = [];
            objectFlows = model.object_edges;
            plannedInputs.clear();
            return;
        }
        const columns = new Set(model.objects.filter(o => o.kind !== 'missing')
            .flatMap(o => o.columns.map(c => columnKey(o.id, c.name))));
        const pair = edge => JSON.stringify([columnKey(edge.source, edge.source_column),
            columnKey(edge.target, edge.target_column)]);
        const evidence = new Set(model.column_edges.filter(e => e.role === 'value').map(pair));
        draftLinks = links.map(link => {
            const present = columns.has(columnKey(link.source, link.source_column))
                && columns.has(columnKey(link.target, link.target_column));
            return { ...link, status: !present ? 'missing' : evidence.has(pair(link)) ? 'matched' : 'draft' };
        });
        const pending = draftLinks.filter(link => link.status === 'draft');
        objectFlows = model.object_edges.concat(pending);
        plannedInputs = indexColumns(pending);
    }
    function loadPayload(next, keepView = false) {
        const previous = state;
        const previousObjects = objects;
        cancelDrawing();
        payload = next;
        model = payload.model;
        objects = new Map(model.objects.map(o => [o.id, o]));
        loadDraftLinks(payload.draft_links || []);
        nameCounts = new Map();
        for (const id of objects.keys()) {
            const name = norm(short(id));
            nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
        }
        if ($('download-result'))
            $('download-result').hidden = true;
        let local = {};
        try {
            local = JSON.parse(localStorage.getItem(localKey('view')) || '{}');
            editorDrafts = JSON.parse(localStorage.getItem(localKey('drafts')) || '{}');
        }
        catch (_) {
            editorDrafts = {};
        }
        const recent = local._local_saved_at > Date.parse(payload.saved_at || 0) ? local : {};
        state = { ...defaults(), ...payload.view, ...recent, ...(keepView ? previous : {}) };
        if (state.graphMode !== 'all')
            state.graphMode = 'focused';
        if (!objects.has(state.overviewFocus))
            state.overviewFocus = null;
        if (keepView && state.graphMode === 'all' && model.objects.some(o => !previousObjects.has(o.id)))
            state.camera = null;
        activePanel = state.panel || (state.field ? 'lineage' : 'fields');
        if (!objects.has(state.root))
            state.root = model.root;
        if (!objects.has(state.focus))
            state.focus = null;
        if (state.field) {
            const column = objects.get(state.root)?.columns.find(c => norm(c.name) === norm(state.field));
            setField(column?.name || '');
        }
        positions = state.positions || {};
        $('project-name').textContent = payload.name;
        $('object-count').textContent = model.objects.length;
        $('database-label').textContent = [...new Set(model.objects.map(databaseName))].join(' / ');
        const resolved = draftLinks.length ? 'SQL sources resolved' : 'Sources resolved';
        $('health-text').textContent = model.issues.length ? `${model.issues.length} issues` : model.objects.length ? resolved : 'No objects yet';
        $('issues-button').classList.toggle('warning', !!model.issues.length);
        $('local-tag').textContent = offline ? 'HTML · editor' : readonly ? 'HTML · viewer' : 'Local project';
        $('save-status').textContent = offline ? (window.SQLAtlasLocal.persistent ? 'Saved in browser' : 'Download the project to save it') : readonly ? 'View saved in browser' : 'Saved';
        $('save-status').classList.toggle('failed', offline && !window.SQLAtlasLocal.persistent);
        $('root-select').innerHTML = [...objects.values()].filter(o => o.kind !== 'missing').sort((a, b) => a.kind === 'view' && b.kind !== 'view' ? -1 : a.name.localeCompare(b.name, 'ru')).map(o => `<option value="${escape(o.id)}">${escape(o.name)}</option>`).join('');
        editorObject = null;
        selectedEdge = null;
        draftEditor?.refresh();
        syncControls();
        renderAll();
        requestAnimationFrame(() => { const bounds = $('canvas').getBoundingClientRect(); if (state.camera && (!state.canvasSize || Math.abs(state.canvasSize.width - bounds.width) < 50))
            applyCamera();
        else
            fit(); });
    }
    function syncControls() {
        const all = state.graphMode === 'all';
        $('draw-link').disabled = !model.objects.some(o => o.kind !== 'missing' && o.columns.length);
        document.querySelector('.graph-toolbar').hidden = all;
        document.querySelector('.graph-switches').hidden = all;
        $('direction-select').hidden = all;
        $('root-select').value = all ? '' : state.root;
        const obj = objects.get(state.root);
        $('field-select').innerHTML = '<option value="">All columns · object graph</option>' + (obj?.columns || []).map(c => `<option value="${escape(c.name)}">${escape(c.name)}</option>`).join('');
        $('root-select').disabled = all || !objects.size;
        $('field-select').disabled = all || !obj?.columns.length;
        $('field-select').value = all ? '' : state.field;
        $('only-chain').checked = state.only;
        $('show-conditions').checked = state.conditions;
        $('show-rows').checked = state.rows;
        $('direction-select').value = state.direction;
        $('direction-select').disabled = !!state.field;
        const activeTab = all ? 'all-objects-tab' : state.field ? 'field-tab' : 'overview-tab';
        for (const button of document.querySelectorAll('.view-tabs button')) {
            button.classList.toggle('active', button.id === activeTab);
            button.setAttribute('aria-pressed', String(button.id === activeTab));
        }
        $('field-tab').disabled = !obj?.columns.length;
        document.querySelector('.workspace').classList.toggle('inspector-hidden', !state.inspector);
        document.querySelector('.workspace').classList.toggle('graph-wide', !!state.wide);
        $('fullscreen-graph').setAttribute('aria-label', state.wide ? 'Restore graph view' : 'Expand graph');
        $('inspector-toggle').setAttribute('aria-expanded', String(state.inspector));
    }
    function viewSnapshot() { return { ...state, positions }; }
    function saveView(immediate = false) {
        clearTimeout(saveTimer);
        try {
            localStorage.setItem(localKey('view'), JSON.stringify({ ...viewSnapshot(), _local_saved_at: Date.now() }));
        }
        catch (_) { }
        if (readonly) {
            $('save-status').textContent = 'View saved in browser';
            return Promise.resolve();
        }
        $('save-status').textContent = 'Saving…';
        const write = () => {
            const view = viewSnapshot();
            saveQueue = saveQueue.catch(() => { }).then(() => api('/api/view', { view })).then(r => { payload.saved_at = r.saved_at; $('save-status').textContent = offline ? (r.persistent ? 'Saved in browser' : 'Download the project to save it') : 'Saved'; $('save-status').classList.toggle('failed', r.persistent === false); }).catch(e => { $('save-status').textContent = 'Unsaved'; $('save-status').classList.add('failed'); toast(e.message, true); throw e; });
            return saveQueue;
        };
        if (immediate)
            return write();
        saveTimer = setTimeout(() => write().catch(() => { }), 500);
        return Promise.resolve();
    }
    function rememberDraft() {
        if (!editorObject || readonly)
            return;
        const obj = objects.get(editorObject);
        if ($('sql-editor').value !== obj.sql)
            editorDrafts[editorObject] = $('sql-editor').value;
        else
            delete editorDrafts[editorObject];
        try {
            localStorage.setItem(localKey('drafts'), JSON.stringify(editorDrafts));
        }
        catch (_) { }
    }
    function computeTrace() {
        const result = { nodes: new Set(), edges: [], fields: new Map(), roles: new Map(), draftIds: new Set() };
        if (state.graphMode === 'all')
            return result;
        const add = (oid, col, role, planned) => {
            result.nodes.add(oid);
            if (!result.fields.has(oid))
                result.fields.set(oid, new Map());
            const names = result.fields.get(oid);
            const n = norm(col);
            const previous = names.get(n);
            if (!previous || (previous.planned && !planned) || (previous.planned === planned && previous.role !== 'value'))
                names.set(n, { name: col, role, planned });
        };
        if (state.field) {
            const index = indexColumns(model.column_edges), visited = new Set();
            const walk = (oid, col, role = 'value', planned = false) => {
                const field = columnKey(oid, col);
                const k = field + '\0' + role + '\0' + planned;
                if (visited.has(k))
                    return;
                visited.add(k);
                add(oid, col, role, planned);
                for (const edge of index.get(field) || []) {
                    const nextRole = role === 'row' ? 'row' : role === 'condition' ? 'condition' : edge.role;
                    if (nextRole === 'condition' && !state.conditions || nextRole === 'row' && !state.rows)
                        continue;
                    result.edges.push({ ...edge, role: nextRole });
                    walk(edge.source, edge.source_column, nextRole, planned);
                }
                for (const link of plannedInputs.get(field) || []) {
                    result.draftIds.add(link.id);
                    walk(link.source, link.source_column, role, true);
                }
            };
            walk(state.root, state.field);
            if (state.rows) {
                const done = new Set();
                while ([...result.nodes].some(n => !done.has(n))) {
                    for (const id of [...result.nodes]) {
                        if (done.has(id))
                            continue;
                        done.add(id);
                        for (const ref of objects.get(id)?.row_dependencies || []) {
                            result.edges.push({ source: ref.object, source_column: ref.column, target: id, target_column: 'Row filters', role: 'row' });
                            const planned = [...result.fields.get(id).values()].every(field => field.planned);
                            walk(ref.object, ref.column, 'row', planned);
                        }
                    }
                }
            }
        }
        else if (state.focus) {
            result.nodes.add(state.focus);
            const visit = (start, direction) => {
                const visited = new Set(), todo = [start];
                while (todo.length) {
                    const id = todo.shift();
                    if (visited.has(id))
                        continue;
                    visited.add(id);
                    for (const edge of objectFlows) {
                        if (direction === 'up' && edge.target === id || direction === 'down' && edge.source === id) {
                            if (edge.status === 'draft') result.draftIds.add(edge.id);
                            else result.edges.push({ ...edge, role: 'value' });
                            const next = direction === 'up' ? edge.source : edge.target;
                            result.nodes.add(next);
                            todo.push(next);
                        }
                    }
                }
            };
            if (state.direction !== 'down')
                visit(state.focus, 'up');
            if (state.direction !== 'up')
                visit(state.focus, 'down');
        }
        for (const edge of result.edges) {
            const pair = edge.source + '\0' + edge.target;
            if (!result.roles.has(pair))
                result.roles.set(pair, new Set());
            result.roles.get(pair).add(edge.role);
        }
        return result;
    }
    function ancestors(root, honorCollapsed = false) {
        const found = new Set(), todo = [root];
        while (todo.length) {
            const id = todo.pop();
            if (found.has(id))
                continue;
            found.add(id);
            if (honorCollapsed && state.collapsed.includes(id))
                continue;
            for (const e of objectFlows)
                if (e.target === id && (e.status !== 'draft' || !state.field || trace.draftIds.has(e.id)))
                    todo.push(e.source);
        }
        return found;
    }
    function renderAll(reposition = false) {
        if (drawing && state.graphMode !== 'all') cancelDrawing();
        trace = computeTrace();
        renderCatalog();
        renderInspector();
        renderGraph(reposition);
        syncControls();
    }
    function renderCatalog() {
        const query = norm($('object-search').value.trim());
        const all = state.graphMode === 'all', focus = all ? state.overviewFocus : state.focus;
        const list = [...objects.values()].filter(o => (catalogKind === 'all' || o.kind === catalogKind) && (!query || norm(o.name).includes(query) || o.columns.some(c => norm(c.name).includes(query)))).sort((a, b) => databaseName(a).localeCompare(databaseName(b)) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, 'ru'));
        let db = '';
        $('object-list').innerHTML = list.map(o => {
            let heading = '';
            if (db !== databaseName(o)) {
                db = databaseName(o);
                heading = `<div class="db-heading">${escape(db)}</div>`;
            }
            const fieldMatch = query && !norm(o.name).includes(query) ? o.columns.find(c => norm(c.name).includes(query)) : null;
            const icon = !all && o.id === state.root ? '◈' : o.kind === 'table' ? '▦' : o.kind === 'missing' ? '?' : '◇';
            const label = all ? o.name.split('.').slice(1).join('.') : short(o.id);
            return heading + `<button class="object-item ${escape(o.kind)} ${focus === o.id ? 'active' : ''}" data-object="${escape(o.id)}" title="${escape(o.name)}"><span class="object-icon">${icon}</span><span class="object-label">${escape(label)}${fieldMatch ? `<small>${escape(fieldMatch.name)}</small>` : ''}</span><span class="mini-count">${o.column_count}</span></button>`;
        }).join('') || '<div class="empty-note">No objects found</div>';
    }
    function nodeFields(id) {
        const o = objects.get(id), active = trace.fields.get(id);
        if (active)
            return [...active.values()].slice(0, 2);
        if (state.field)
            return [];
        return o.columns.slice(0, 2).map(c => ({ name: c.name, role: 'base' }));
    }
    function graphScope() {
        if (state.graphMode === 'all')
            return [...objects.keys()];
        let ids = ancestors(state.root, true);
        if (state.focus && !ids.has(state.focus))
            for (const id of ancestors(state.focus, true))
                ids.add(id);
        if (state.focus && !state.field)
            for (const id of trace.nodes)
                ids.add(id);
        if (state.only && trace.nodes.size)
            ids = new Set([...ids].filter(id => trace.nodes.has(id)));
        return [...ids].filter(id => objects.has(id));
    }
    function graphConnections(ids, cardHeight) {
        graphCards = new Map(ids.map(id => [id, { incoming: [], outgoing: [], height: cardHeight }]));
        const lines = [], counts = new Map();
        for (const edge of objectFlows) {
            const { source, target } = edge;
            if (!graphCards.has(source) || !graphCards.has(target))
                continue;
            const draft = edge.status === 'draft';
            if (draft && state.graphMode !== 'all' && state.field && !trace.draftIds.has(edge.id))
                continue;
            const roles = draft ? ['draft'] : trace.roles.get(source + '\0' + target) || [null];
            for (const role of roles) {
                const line = { source, target, role, draft: draft ? edge : null };
                lines.push(line);
                const pair = source + '\0' + target;
                counts.set(pair, (counts.get(pair) || 0) + 1);
                graphCards.get(source).outgoing.push(line);
                graphCards.get(target).incoming.push(line);
            }
        }
        for (const card of graphCards.values()) {
            const count = Math.max(card.incoming.length, card.outgoing.length);
            card.height = Math.max(cardHeight, 24 + (count - 1) * PORT_GAP);
        }
        // opposite directions need separate curves between the same two cards
        for (const line of lines) {
            const opposite = counts.get(line.target + '\0' + line.source);
            line.offset = opposite && line.source !== line.target
                ? (line.source < line.target ? -1 : 1) * (opposite + 1) * PORT_GAP : 0;
        }
        return lines;
    }
    function layout(ids) {
        const depth = new Map(), active = new Set();
        const getDepth = id => {
            if (depth.has(id))
                return depth.get(id);
            if (active.has(id))
                return 0;
            active.add(id);
            const consumers = graphCards.get(id).outgoing;
            const d = consumers.length ? 1 + Math.max(...consumers.map(e => getDepth(e.target))) : 0;
            active.delete(id);
            depth.set(id, d);
            return d;
        };
        ids.forEach(getDepth);
        const max = Math.max(0, ...depth.values()), levels = new Map();
        for (const id of ids) {
            const rank = max - depth.get(id);
            if (!levels.has(rank))
                levels.set(rank, []);
            levels.get(rank).push(id);
        }
        const pos = {};
        const centerY = id => pos[id].y + graphCards.get(id).height / 2;
        const levelHeight = list => list.reduce((sum, id) => sum + graphCards.get(id).height + GAPY, -GAPY);
        const totalHeight = Math.max(0, ...Array.from(levels.values(), levelHeight));
        for (const rank of [...levels.keys()].sort((a, b) => b - a)) {
            const list = levels.get(rank);
            const center = id => {
                const consumers = graphCards.get(id).outgoing.filter(e => pos[e.target]);
                return consumers.length ? consumers.reduce((sum, e) => sum + centerY(e.target), 0) / consumers.length : 0;
            };
            list.sort((a, b) => center(a) - center(b) || short(a).localeCompare(short(b), 'ru'));
            let y = 45 + (totalHeight - levelHeight(list)) / 2;
            for (const id of list) {
                pos[id] = { x: 45 + rank * GAPX, y };
                y += graphCards.get(id).height + GAPY;
            }
        }
        // align targets with their sources while keeping cards apart
        for (const rank of [...levels.keys()].sort((a, b) => a - b)) {
            const list = levels.get(rank);
            const desired = id => {
                const card = graphCards.get(id);
                if (!card.incoming.length)
                    return pos[id].y;
                return card.incoming.reduce((sum, e) => sum + centerY(e.source), 0) / card.incoming.length - card.height / 2;
            };
            list.sort((a, b) => desired(a) - desired(b));
            let floor = 40;
            for (const id of list) {
                pos[id].y = Math.max(floor, desired(id));
                floor = pos[id].y + graphCards.get(id).height + GAPY;
            }
        }
        return pos;
    }
    function updatePositions(saved, grew) {
        const existing = graphNodes.filter(id => saved[id]);
        const added = graphNodes.filter(id => !saved[id]);
        if (!existing.length) return layout(graphNodes);
        if (!grew && !added.length) return saved;

        const automatic = added.length ? layout(graphNodes) : {};
        const placed = grew ? [] : existing;
        const toPlace = grew ? existing.sort((a, b) => saved[a].y - saved[b].y).concat(added) : added;
        for (const id of toPlace) {
            const p = saved[id] || automatic[id], height = graphCards.get(id).height;
            const neighbors = placed.filter(other => Math.abs(saved[other].x - p.x) < W)
                .sort((a, b) => saved[a].y - saved[b].y);
            for (const other of neighbors) {
                if (p.y + height <= saved[other].y) break;
                const bottom = saved[other].y + graphCards.get(other).height;
                if (p.y < bottom) p.y = bottom + GAPY;
            }
            saved[id] = p;
            placed.push(id);
        }
        return saved;
    }
    function spacePorts(saved) {
        const center = id => saved[id].y + graphCards.get(id).height / 2;
        for (const [id, card] of graphCards) {
            const spread = (lines, other, port) => {
                lines.sort((a, b) => center(a[other]) - center(b[other]) || a[other].localeCompare(b[other]));
                const first = center(id) - (lines.length - 1) * PORT_GAP / 2;
                lines.forEach((line, index) => { line[port] = first + index * PORT_GAP; });
            };
            spread(card.incoming, 'source', 'endY');
            spread(card.outgoing, 'target', 'startY');
        }
    }
    function layoutKey() {
        if (state.graphMode === 'all')
            return 'all-objects';
        return state.root + (state.field ? '|fields' : '|objects') + (state.only && trace.nodes.size ? '|chain|' + (state.field || state.focus) + '|c' + state.conditions + '|r' + state.rows : '|all');
    }
    function svgEl(tag, attrs = {}, text) { const e = document.createElementNS(ns, tag); for (const [k, v] of Object.entries(attrs))
        e.setAttribute(k, v); if (text !== undefined)
        e.textContent = text; return e; }
    function wrap(text, width = 27) { const lines = []; let s = text; while (s.length > width && lines.length < 2) {
        let at = s.lastIndexOf('_', width);
        if (at < width * .45)
            at = width;
        else
            at++;
        lines.push(s.slice(0, at));
        s = s.slice(at);
    } lines.push(s); return lines.slice(0, 3); }
    function edgePath(line, saved) {
        const { source, target, startY, endY, offset } = line;
        const from = saved[source], to = saved[target];
        const sourceHeight = graphCards.get(source).height, targetHeight = graphCards.get(target).height;
        if (source === target) {
            const x = from.x + W;
            return `M${x},${startY - 6} C${x + 42},${startY - 25} ${x + 42},${endY + 25} ${x + 2},${endY + 6}`;
        }
        if (Math.abs(from.x - to.x) < W / 2 && (from.y + sourceHeight < to.y || to.y + targetHeight < from.y)) {
            const below = from.y < to.y;
            const y1 = below ? from.y + sourceHeight : from.y;
            const y2 = below ? to.y - 2 : to.y + targetHeight + 2;
            const x1 = from.x + W * (startY - from.y) / sourceHeight;
            const x2 = to.x + W * (endY - to.y) / targetHeight;
            const middle = (y1 + y2) / 2;
            return `M${x1},${y1} C${x1 + offset},${middle} ${x2 + offset},${middle} ${x2},${y2}`;
        }
        const right = from.x <= to.x;
        const x1 = right ? from.x + W : from.x, x2 = right ? to.x - 2 : to.x + W + 2;
        const bend = (right ? 1 : -1) * Math.max(24, Math.abs(x2 - x1) * .48);
        return `M${x1},${startY} C${x1 + bend},${startY + offset} ${x2 - bend},${endY + offset} ${x2},${endY}`;
    }
    function draftRoute(link) {
        const endpoint = side => (objects.get(link[side])?.name || link[side]) + '.[' + link[side + '_column'] + ']';
        return endpoint('source') + ' → ' + endpoint('target');
    }
    function renderGraph(reposition = false) {
        const all = state.graphMode === 'all', showFields = !all && !!state.field;
        const focus = all ? state.overviewFocus : state.focus;
        graphNodes = graphScope();
        const baseHeight = showFields ? 118 : 80, previousCards = graphCards;
        const lines = graphConnections(graphNodes, baseHeight);
        const key = layoutKey();
        if (reposition || !positions[key]) {
            positions[key] = layout(graphNodes);
        } else {
            const previous = positions[key] === renderedPositions ? previousCards : null;
            const grew = graphNodes.some(id => graphCards.get(id).height > (previous?.get(id)?.height ?? baseHeight));
            positions[key] = updatePositions(positions[key], grew);
        }
        const saved = positions[key];
        renderedPositions = saved;
        spacePorts(saved);
        $('graph-edges').replaceChildren();
        $('graph-nodes').replaceChildren();
        const hasSelection = trace.nodes.size > 0;
        for (const line of lines) {
            const { source, target, role, draft } = line;
            const d = edgePath(line, saved);
            const group = svgEl('g', { class: 'edge-link' });
            const label = role === 'row' ? 'row filter' : role || 'dependency';
            const title = draft ? 'Draft lineage · ' + draftRoute(draft) : `${objects.get(source).name} → ${objects.get(target).name} · ${label}`;
            group.append(svgEl('title', {}, title));
            const cls = draft ? 'edge draft-link' : 'edge' + (role ? ' active ' + role : hasSelection ? ' inactive' : '');
            group.append(svgEl('path', { d, class: cls, 'marker-end': `url(#arrow-${role || 'base'})` }));
            group.append(svgEl('path', { d, class: 'edge hit', 'data-source': source, 'data-target': target }));
            group.addEventListener('pointerdown', e => e.stopPropagation());
            if (draft && !readonly) {
                group.setAttribute('role', 'button');
                group.setAttribute('tabindex', '0');
                group.setAttribute('aria-label', 'Edit ' + title);
                group.addEventListener('keydown', e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        draftEditor.openEdit(draft.id);
                    }
                });
            }
            group.addEventListener('click', () => {
                if (drawing) return;
                if (draft && !readonly) {
                    draftEditor.openEdit(draft.id);
                    return;
                }
                selectedEdge = { source, target };
                if (all) state.overviewFocus = target;
                else state.focus = target;
                state.inspector = true;
                activePanel = 'lineage';
                renderAll();
                saveView();
            });
            $('graph-edges').append(group);
        }
        for (const id of graphNodes) {
            const obj = objects.get(id), p = saved[id], isFinal = !all && id === state.root;
            const g = svgEl('g', { class: `graph-node ${isFinal ? 'final ' : ''}${focus === id ? 'selected ' : ''}${hasSelection && !trace.nodes.has(id) ? 'inactive' : ''}`, transform: `translate(${p.x},${p.y})`, tabindex: '0', role: 'button', 'aria-label': obj.name, 'data-object': id });
            g.append(svgEl('title', {}, `${obj.name}\n${countLabel(obj.column_count, 'column')}`));
            g.append(svgEl('rect', { width: W, height: graphCards.get(id).height, rx: 8, class: 'node-box' }));
            const color = isFinal ? '#8b7fbb' : obj.kind === 'table' ? '#789bca' : obj.kind === 'missing' ? '#c09a54' : '#58a99d';
            g.append(svgEl('rect', { x: 0, y: 16, width: 3, height: 26, rx: 1.5, fill: color }));
            g.append(isFinal ? svgEl('path', { d: 'M14 11 L19 16 L14 21 L9 16 Z', class: 'root-symbol' })
                : svgEl('circle', { cx: 14, cy: 16, r: 2.5, fill: color }));
            g.append(svgEl('text', { x: 23, y: 19, class: 'node-type' }, isFinal ? 'ROOT OBJECT' : obj.kind === 'table' ? 'TABLE' : obj.kind === 'missing' ? 'MISSING DEFINITION' : 'VIEW'));
            const namespace = obj.name.split('.').slice(0, 2).join('.');
            g.append(svgEl('text', { x: W - 12, y: 19, 'text-anchor': 'end', class: 'node-count' },
                namespace.length > 27 ? namespace.slice(0, 26) + '…' : namespace));
            const lines = wrap(short(id));
            lines.slice(0, 2).forEach((line, i) => g.append(svgEl('text', { x: 14, y: 40 + i * 14, class: 'node-name' }, i === 1 && lines.length > 2 ? line + '…' : line)));
            g.append(svgEl('line', { x1: 12, y1: 65, x2: W - 12, y2: 65, stroke: '#edf1f5' }));
            const fields = showFields ? nodeFields(id) : [];
            fields.forEach((field, i) => {
                const label = field.name.length > 30 ? field.name.slice(0, 29) + '…' : field.name;
                const style = field.planned ? 'draft-field' : field.role === 'base' ? '' : field.role === 'condition' ? 'condition' : 'active';
                g.append(svgEl('text', { x: 15, y: 83 + i * 17, class: 'node-field ' + style }, (field.planned ? 'Draft · ' : '· ') + label));
            });
            if (!fields.length)
                g.append(svgEl('text', { x: 15, y: showFields ? 85 : 76, class: 'node-subtitle' }, showFields ? 'Does not contribute to the column value' : countLabel(obj.column_count, 'column') + (!all && state.collapsed.includes(id) ? ' · sources collapsed' : '')));
            const count = trace.fields.get(id)?.size || obj.column_count;
            if (showFields && count > 2)
                g.append(svgEl('text', { x: W - 12, y: 108, 'text-anchor': 'end', class: 'node-count' }, `+${count - 2} in lineage`));
            if (drawing?.source === id) g.classList.add('draft-source');
            g.addEventListener('pointerdown', e => {
                if (e.button !== 0 || !e.isPrimary) return;
                e.stopPropagation();
                if (drawing) {
                    if (!obj.columns.length || obj.kind === 'missing') return;
                    const hadSource = !!drawing.source;
                    if (!hadSource) pickDrawingSource(id);
                    gesture = { type: 'link', hadSource, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, moved: false };
                } else {
                    const c = state.camera || { k: 1 };
                    gesture = { type: 'node', id, startX: e.clientX, startY: e.clientY, x: p.x, y: p.y, k: c.k, moved: false };
                }
                $('canvas').setPointerCapture(e.pointerId);
            });
            g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (!drawing) focusObject(id);
                else if (obj.columns.length && obj.kind !== 'missing') {
                    if (drawing.source) finishDrawing(id);
                    else pickDrawingSource(id);
                }
            } });
            if (!all && (obj.dependencies.length || draftLinks.some(link => link.target === id && link.status === 'draft' && (!state.field || trace.draftIds.has(link.id))))) {
                const collapsed = state.collapsed.includes(id), fold = svgEl('g', { role: 'button', tabindex: '0', 'aria-label': `${collapsed ? 'Expand' : 'Collapse'} sources ${obj.name}`, class: 'fold-node' });
                fold.append(svgEl('rect', { x: W - 25, y: 27, width: 17, height: 17, rx: 4, fill: '#f0f5f7', stroke: '#dde6ec' }), svgEl('text', { x: W - 16.5, y: 40, 'text-anchor': 'middle', fill: '#638b9a', 'font-size': 14 }, collapsed ? '+' : '−'));
                const toggle = e => { e.stopPropagation(); state.collapsed = collapsed ? state.collapsed.filter(x => x !== id) : [...state.collapsed, id]; renderAll(true); fit(); saveView(); };
                fold.addEventListener('pointerdown', e => e.stopPropagation());
                fold.addEventListener('click', toggle);
                fold.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggle(e);
                } });
                g.append(fold);
            }
            $('graph-nodes').append(g);
        }
        $('canvas-empty').hidden = !!graphNodes.length;
        $('canvas-empty').textContent = objects.size ? 'No objects match this filter' : 'Create an object or import SQL to start your graph';
        $('selection-description').textContent = all ? 'All project objects and their dependencies' : state.field ? `Column “${state.field}” · ${countLabel(trace.nodes.size, 'object')} in lineage` : state.focus ? `Dependencies of “${sourceLabel(state.focus)}”` : 'All dependencies of the root object';
        const plans = lines.filter(line => line.draft).length;
        if (plans) $('selection-description').append(' · ' + countLabel(plans, 'draft connection'));
        $('graph-stats').textContent = `${countLabel(graphNodes.length, 'object')} · ${countLabel(lines.length, 'edge')}`;
        applyCamera();
    }
    function applyCamera() { const c = state.camera || { x: 0, y: 0, k: 1 }; $('viewport').setAttribute('transform', `translate(${c.x},${c.y}) scale(${c.k})`); $('zoom-reset').textContent = Math.round(c.k * 100) + '%'; }
    function fit() {
        if (!state || !trace)
            return;
        const p = positions[layoutKey()] || {}, list = graphNodes.map(id => p[id]).filter(Boolean);
        if (!list.length)
            return;
        const canvas = $('canvas').getBoundingClientRect(), minX = Math.min(...list.map(p => p.x)), minY = Math.min(...list.map(p => p.y)), maxX = Math.max(...list.map(p => p.x + W)), maxY = Math.max(...graphNodes.map(id => p[id].y + graphCards.get(id).height));
        const k = Math.min(1.2, Math.max(.15, Math.min((canvas.width - 70) / (maxX - minX), (canvas.height - 85) / (maxY - minY))));
        state.camera = { k, x: (canvas.width - (maxX - minX) * k) / 2 - minX * k, y: (canvas.height - 45 - (maxY - minY) * k) / 2 - minY * k };
        state.canvasSize = { width: canvas.width, height: canvas.height };
        applyCamera();
        saveView();
    }
    function zoom(factor, cx, cy) {
        const bounds = $('canvas').getBoundingClientRect(), c = state.camera || { x: 0, y: 0, k: 1 };
        cx = cx ?? bounds.width / 2;
        cy = cy ?? bounds.height / 2;
        const k = Math.max(.12, Math.min(2.8, c.k * factor)), ratio = k / c.k;
        state.camera = { k, x: cx - (cx - c.x) * ratio, y: cy - (cy - c.y) * ratio };
        applyCamera();
        saveView();
    }
    function focusObject(id, keepField = false) {
        rememberDraft();
        selectedEdge = null;
        if (state.graphMode === 'all')
            state.overviewFocus = id;
        else {
            state.focus = id;
            if (!keepField) state.field = '';
        }
        if (!keepField) activePanel = 'fields';
        state.inspector = true;
        renderAll();
        saveView();
    }
    function chooseField(id, name) {
        rememberDraft();
        const changed = state.graphMode === 'all' || id !== state.root;
        state.graphMode = 'focused';
        state.root = id;
        setField(name);
        state.focus = id;
        state.inspector = true;
        selectedEdge = null;
        activePanel = 'lineage';
        renderAll();
        if (changed || state.only) fit();
        saveView();
    }
    function renderInspector() {
        const obj = inspectedObject();
        $('object-actions').hidden = !obj || obj.kind === 'missing' || readonly;
        $('column-search').disabled = !obj;
        if (!obj) {
            editorObject = null;
            $('inspector-kind').textContent = objects.size ? 'PROJECT OBJECTS' : 'NEW PROJECT';
            $('inspector-name').textContent = objects.size ? 'Select an object' : 'Add your first object';
            $('inspector-path').textContent = objects.size ? 'Choose a table or view to inspect its columns.' : 'Add table or view definitions';
            $('inspector-metrics').innerHTML = '';
            $('make-root').hidden = true;
            $('sql-editor').value = '';
            $('sql-editor').readOnly = true;
            $('sql-error').hidden = true;
            $('sql-state').textContent = 'No object selected';
            $('apply-sql').disabled = true;
            $('column-list').innerHTML = '<div class="empty-note">Columns appear here when you select an object.</div>';
            $('lineage-details').innerHTML = '<div class="empty-note">Transformations for the selected column appear here.</div>';
            setPanel('fields');
            return;
        }
        const id = obj.id;
        if (editorObject !== id) {
            rememberDraft();
            editorObject = id;
            $('sql-editor').value = editorDrafts[id] ?? obj.sql;
            $('sql-error').hidden = true;
        }
        $('sql-editor').readOnly = readonly;
        $('apply-sql').disabled = readonly || obj.kind === 'missing';
        $('sql-state').textContent = readonly ? 'SQL in saved graph' : editorDrafts[id] ? 'Draft · unapplied' : 'Saved definition';
        const tableLabel = obj.insert_target ? 'TARGET TABLE' : 'SOURCE TABLE';
        $('inspector-kind').textContent = state.graphMode !== 'all' && id === state.root ? 'ROOT OBJECT' : obj.kind === 'table' ? tableLabel : obj.kind === 'missing' ? 'DEFINITION MISSING' : 'VIEW';
        $('inspector-name').textContent = short(id);
        $('inspector-path').textContent = obj.name;
        const consumers = model.object_edges.filter(e => e.source === id).length;
        const sql = draftLinks.length ? 'SQL ' : '';
        $('inspector-metrics').innerHTML = `<div class="metric"><strong>${obj.column_count}</strong><span>columns</span></div><div class="metric"><strong>${obj.dependencies.length}</strong><span>${sql}sources</span></div><div class="metric"><strong>${consumers}</strong><span>${sql}consumers</span></div>`;
        $('make-root').hidden = obj.kind === 'missing' || (state.graphMode !== 'all' && id === state.root);
        $('column-search').value = editorObject === id ? $('column-search').value : '';
        renderColumns();
        renderDetails();
        setPanel(activePanel);
    }
    function setPanel(panel) { activePanel = panel; state.panel = panel; for (const p of ['fields', 'lineage', 'sql'])
        $('panel-' + p).hidden = p !== panel; document.querySelectorAll('[data-panel]').forEach(b => b.classList.toggle('active', b.dataset.panel === panel)); }
    function renderColumns() {
        const obj = inspectedObject(), query = norm($('column-search').value), active = trace.fields.get(obj.id);
        $('column-list').innerHTML = obj.columns.map((col, i) => ({ col, i })).filter(({ col }) => norm(col.name).includes(query)).map(({ col, i }) => `<button class="column-item ${active?.has(norm(col.name)) ? 'active' : ''}" data-column="${escape(col.name)}" data-owner="${escape(obj.id)}"><span class="column-number">${String(i + 1).padStart(2, '0')}</span><span class="column-label">${escape(col.name)}</span><span class="column-type">${escape(col.type === 'UNKNOWN' ? '' : col.type)}</span><span class="column-arrow">↗</span></button>`).join('') || '<div class="empty-note">No columns available. Import the source definition.</div>';
    }
    function draftDetails(id, column) {
        const links = draftLinks.filter(link => column === undefined
            ? link.source === id || link.target === id
            : link.target === id && norm(link.target_column) === norm(column));
        return links.map(link => {
            const label = { draft: 'Draft', matched: 'Established by SQL', missing: 'Missing endpoint' }[link.status];
            const route = escape(draftRoute(link));
            const control = readonly ? route : `<button class="detail-select" data-edit-draft="${escape(link.id)}">${route}</button>`;
            return `<div class="detail-source draft-detail"><span class="draft-status" data-status="${link.status}">${label}</span> ${control}</div>`;
        }).join('');
    }
    function renderDetails() {
        const obj = inspectedObject(), id = obj.id;
        const connection = selectedEdge ? `<div class="panel-note">${escape(sourceLabel(selectedEdge.source))} → ${escape(sourceLabel(selectedEdge.target))}</div>` : '';
        if (state.graphMode === 'all' || !state.field) {
            const deps = obj.dependencies.map(d => `<div class="detail-card"><h3>${escape(short(d))}</h3><div class="detail-source">${escape(objects.get(d)?.name || d)}</div><button class="detail-jump" data-jump="${escape(d)}">Show object ↗</button></div>`).join('');
            $('lineage-details').innerHTML = connection + '<div class="detail-intro">Select a column on the Columns tab to see its sources and expressions.</div>' + draftDetails(id) + deps;
            return;
        }
        const active = trace.fields.get(id), cols = obj.columns.filter(c => active?.has(norm(c.name)));
        let html = `<div class="detail-intro">Column lineage <strong>“${escape(state.field)}”</strong>${id !== state.root ? `<br>Step: ${escape(short(id))}` : ''}</div>`;
        html += connection;
        if (!cols.length)
            html += '<div class="empty-note">This object is outside the selected lineage. Turn on Row filters above the graph to see filtering dependencies.</div>';
        for (const col of cols) {
            const inputs = trace.edges.filter(e => e.target === id && norm(e.target_column) === norm(col.name) && (!selectedEdge || e.source === selectedEdge.source));
            const sources = [...new Map(inputs.map(e => [e.source + '\0' + e.source_column + '\0' + e.role, e])).values()];
            html += `<article class="detail-card"><h3>${escape(col.name)}</h3>`;
            html += draftDetails(id, col.name);
            for (const e of sources)
                html += `<div class="detail-source"><span class="rule-tag ${e.role === 'condition' ? 'condition' : ''}">${e.role === 'condition' ? 'Condition' : e.role === 'row' ? 'Rows' : 'Source'}</span> <button class="detail-select" data-jump="${escape(e.source)}">${escape(sourceLabel(e.source))}.[${escape(e.source_column)}]</button></div>`;
            const expressions = col.expressions || [];
            if (obj.kind === 'table' && !expressions.length)
                html += `<span class="rule-tag">${obj.insert_target ? 'Table column' : 'Source table column'}</span>`;
            expressions.slice(0, 12).forEach(e => { html += `<span class="rule-tag ${['NULL', 'Constant'].includes(e.type) ? 'constant' : ''}">${escape(e.type)}${e.branch ? ' · branch ' + escape(e.branch) : ''}</span><pre>${escape(e.expression)}</pre>`; });
            if (expressions.length > 12)
                html += `<div class="panel-note">${expressions.length - 12} more expressions contribute to this column.</div>`;
            html += '</article>';
        }
        if (state.rows && obj.row_dependencies?.length)
            html += `<div class="panel-note">Row filtering depends on ${obj.row_dependencies.length} columns. Dotted lines with open arrowheads show these dependencies.</div>`;
        $('lineage-details').innerHTML = html;
    }
    function showIssues() {
        $('issues-list').innerHTML = model.issues.length ? model.issues.map(i => `<div class="issue-card ${escape(i.severity)}"><strong>${escape(objects.get(i.object)?.name || i.object)}</strong>${escape(i.message)}</div>`).join('') : `<div class="good-model">All ${model.objects.length} objects resolved. Column analysis completed without diagnostics.<br><br>SQL Atlas analyzes static dependencies without executing queries against a database.</div>`;
        $('issues-dialog').showModal();
    }
    function renderRemoval(impact) {
        const columnNames = names => names.map(escape).join(', ');
        const affected = impact.downstream.map(obj =>
            `<li><strong>${escape(obj.name)}</strong> · ${escape(obj.kind)}<br>${obj.columns.length ? columnNames(obj.columns) : 'Source relation only'}</li>`);
        const mappings = impact.mappings.map(mapping =>
            `<li><strong>${mapping.removed ? 'Remove' : 'Keep'} · ${escape(mapping.target)}</strong>
            <div>${columnNames(mapping.columns)}</div><pre>${escape(mapping.sql)}</pre></li>`);
        const touched = draftLinks.filter(link => link.source === removal.id || link.target === removal.id);
        const plans = touched.length ? `<h3>Draft connections</h3><p>These plans stay saved. Restore or edit the missing endpoint in Connections.</p><ul>${touched.map(link => '<li>' + escape(draftRoute(link)) + '</li>').join('')}</ul>` : '';
        return `<h3>${escape(impact.name)}</h3><p>Remove this definition and its columns from the local project.</p>
            <div class="removal-columns">${columnNames(impact.columns) || 'No resolved columns'}</div>
            <h3>Downstream views and columns</h3>
            ${affected.length ? `<p>These definitions stay in the project. Their lineage can show a missing source until you restore the definition.</p><ul>${affected.join('')}</ul>` : '<p>None found.</p>'}
            <h3>INSERT mappings</h3>
            ${mappings.length ? `<p>Each entry shows what will happen to that statement.</p><ul>${mappings.join('')}</ul>` : '<p>None affected.</p>'}${plans}`;
    }
    async function openRemoval() {
        const obj = inspectedObject();
        if (!obj || obj.kind === 'missing' || readonly) return;
        const request = { id: obj.id };
        removal = request;
        $('removal-error').hidden = true;
        $('confirm-removal').disabled = true;
        $('cancel-removal').disabled = false;
        $('removal-impact').textContent = 'Checking dependencies…';
        $('remove-dialog').showModal();
        try {
            const impact = await api('/api/removal-preview', { object_id: obj.id });
            if (removal !== request || !$('remove-dialog').open) return;
            request.token = impact.token;
            $('removal-impact').innerHTML = renderRemoval(impact);
            if (impact.errors.length) {
                $('removal-error').textContent = 'Resolve these SQL issues before removing the definition.\n' + impact.errors.join('\n');
                $('removal-error').hidden = false;
            } else {
                $('confirm-removal').disabled = false;
            }
        }
        catch (e) {
            if (removal !== request) return;
            $('removal-error').textContent = e.message;
            $('removal-error').hidden = false;
            $('removal-impact').textContent = obj.name;
        }
    }
    async function confirmRemoval() {
        if (!removal?.token || $('confirm-removal').disabled) return;
        const { id, token } = removal;
        $('confirm-removal').disabled = $('cancel-removal').disabled = true;
        try {
            await saveView(true);
            const next = await api('/api/remove-object', { object_id: id, token });
            delete editorDrafts[id];
            try { localStorage.setItem(localKey('drafts'), JSON.stringify(editorDrafts)); }
            catch (_) { }
            $('remove-dialog').close();
            loadPayload(next);
            toast('Object definition removed from the project.');
        }
        catch (e) {
            $('removal-error').textContent = e.message;
            $('removal-error').hidden = false;
        }
        finally {
            $('cancel-removal').disabled = false;
        }
    }
    async function readFile(file) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes[0] === 255 && bytes[1] === 254)
            return new TextDecoder('utf-16le').decode(bytes);
        if (bytes[0] === 254 && bytes[1] === 255)
            return new TextDecoder('utf-16be').decode(bytes);
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        }
        catch (_) {
            return new TextDecoder('windows-1251').decode(bytes);
        }
    }
    function setImportFiles(files) {
        importFiles = files;
        $('sql-files').value = '';
        $('import-files-list').textContent = files.map(file => file.name).join(' · ');
        $('clear-import-files').hidden = !files.length;
    }
    function download(text, filename, type) {
        if (lastDownloadUrl)
            URL.revokeObjectURL(lastDownloadUrl);
        lastDownloadUrl = URL.createObjectURL(new Blob([text], { type }));
        let notice = $('download-result');
        if (!notice) {
            notice = document.createElement('div');
            notice.id = 'download-result';
            notice.className = 'download-result';
            notice.setAttribute('role', 'status');
            const label = document.createElement('span');
            label.textContent = 'File ready: ';
            const link = document.createElement('a');
            link.id = 'download-link';
            const close = document.createElement('button');
            close.textContent = '×';
            close.setAttribute('aria-label', 'Hide download link');
            close.onclick = () => notice.hidden = true;
            notice.append(label, link, close);
            document.body.append(notice);
        }
        const link = $('download-link');
        link.href = lastDownloadUrl;
        link.download = filename;
        link.textContent = filename;
        notice.hidden = false;
        link.click();
    }
    async function exportProject() {
        try {
            await saveView(true);
            const project = readonly ? { format_version: 1, id: payload.id, name: payload.name, root: state.root, view: viewSnapshot(), definitions: model.objects.filter(o => o.kind !== 'missing').map(o => ({ name: o.name, database: o.database, sql: o.sql, source: o.source })), draft_links: payload.draft_links || [], snapshot: model } : await api('/api/export');
            download(JSON.stringify(project, null, 2), 'SQL_Atlas.lineage.json', 'application/json');
            toast('Project saved to file');
        }
        catch (e) {
            toast(e.message, true);
        }
    }
    async function exportHTML() {
        try {
            $('save-status').textContent = 'Preparing HTML…';
            await saveView(true);
            if (offline) {
                $('save-status').textContent = 'Creating HTML…';
                download(await window.SQLAtlasLocal.html(), 'SQL_Atlas.html', 'text/html');
                $('save-status').textContent = window.SQLAtlasLocal.persistent ? 'Saved in browser' : 'Download the project to save it';
                toast('HTML editor saved with the current project. Open it in a browser.');
                return;
            }
            if (readonly) {
                toast('This is an HTML snapshot. Use the local editor to export a new copy.');
                return;
            }
            const r = await fetch('/api/export-html');
            if (!r.ok)
                throw new Error('Could not create the HTML file.');
            download(await r.text(), 'sql_lineage.html', 'text/html');
            toast('HTML saved. You can open it offline in a browser without Python.');
        }
        catch (e) {
            toast(e.message, true);
        }
    }
    function openImport() {
        if (readonly) {
            toast('Use the local editor to import SQL and recalculate lineage.');
            return;
        }
        $('import-error').hidden = true;
        setImportFiles(importFiles);
        $('import-dialog').showModal();
    }
    function importMessage(result) {
        if (!result.import_summary)
            return `Analyzed ${result.imported} SQL statement${result.imported === 1 ? '' : 's'}.`;
        const { definitions, inserts, skipped } = result.import_summary;
        const analyzed = [];
        if (definitions)
            analyzed.push(`${definitions} definition${definitions === 1 ? '' : 's'}`);
        if (inserts)
            analyzed.push(`${inserts} INSERT statement${inserts === 1 ? '' : 's'}`);
        const skippedTypes = Object.entries(skipped).map(([type, count]) => `${count} ${type}`);
        return `Analyzed ${analyzed.join(' and ')}.` +
            (skippedTypes.length ? ` Skipped ${skippedTypes.join(', ')}.` : '');
    }
    async function runImport() {
        const button = $('run-import');
        button.disabled = true;
        $('import-error').hidden = true;
        try {
            const files = [];
            const sql = $('import-text').value;
            const database = $('import-database').value;
            const objectName = $('import-name').value.trim() || null;
            for (const file of importFiles) {
                if (file.size > 15 * 1024 * 1024)
                    throw new Error(`${file.name} exceeds the 15 MB file limit.`);
                files.push({ name: file.name, text: await readFile(file) });
            }
            if (sql.trim())
                files.push({ name: 'Pasted SQL', text: sql });
            if (!files.length)
                throw new Error('Choose a file or paste SQL.');
            await saveView(true);
            const next = await api('/api/import', { files, database, object_name: objectName });
            $('import-dialog').close();
            setImportFiles([]);
            $('import-text').value = '';
            const oldMatches = new Set(draftLinks.filter(link => link.status === 'matched').map(link => link.id));
            loadPayload(next, true);
            const established = draftLinks.filter(link => link.status === 'matched' && !oldMatches.has(link.id)).length;
            toast(importMessage(next) + (established ? ` SQL established ${countLabel(established, 'draft connection')}.` : ''));
        }
        catch (e) {
            $('import-error').textContent = `${e.message}\nThe previous graph is intact. You can correct this import and retry.`;
            $('import-error').hidden = false;
            $('import-error').scrollIntoView({ block: 'nearest' });
        }
        finally {
            button.disabled = false;
        }
    }
    async function applySQL() {
        const id = editorObject, sql = $('sql-editor').value;
        rememberDraft();
        $('apply-sql').disabled = true;
        $('sql-error').hidden = true;
        try {
            await saveView(true);
            const next = await api('/api/edit', { object_id: id, sql });
            delete editorDrafts[id];
            try {
                localStorage.setItem(localKey('drafts'), JSON.stringify(editorDrafts));
            }
            catch (_) { }
            editorObject = null;
            loadPayload(next, true);
            activePanel = 'sql';
            setPanel('sql');
            toast('SQL applied. The graph and its dependencies are up to date.');
        }
        catch (e) {
            $('sql-error').textContent = e.message;
            $('sql-error').hidden = false;
            toast('SQL could not be applied. The last valid graph was kept.', true);
        }
        finally {
            $('apply-sql').disabled = false;
        }
    }
    function insertSqlText(editor, text) {
        // chrome's native editing command records undo and fires the draft's input event
        if (document.activeElement === editor && document.execCommand?.('insertText', false, text))
            return;
        editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end');
        editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function sqlLineStart(value, position) {
        return position === 0 ? 0 : value.lastIndexOf('\n', position - 1) + 1;
    }
    function indentSql(editor, outdent) {
        const { value, selectionStart: start, selectionEnd: end, selectionDirection } = editor;
        const prefix = outdent ? '' : '    ';
        if (!outdent && start === end) {
            insertSqlText(editor, prefix);
            return;
        }
        const firstLine = sqlLineStart(value, start);
        // a selection ending at column zero belongs to the preceding line
        const nextBreak = value.indexOf('\n', start === end ? end : end - 1);
        const blockEnd = nextBreak === -1 ? value.length : nextBreak;
        const block = value.slice(firstLine, blockEnd);
        let newStart = start, newEnd = end, lineStart = firstLine;
        const lines = block.split('\n').map(line => {
            const removed = outdent ? (line.match(/^(?: {0,3}\t| {1,4})/)?.[0].length ?? 0) : 0;
            // keep selection endpoints on the same text when indentation changes
            if (lineStart === firstLine)
                newStart += prefix.length - Math.min(removed, start - lineStart);
            newEnd += prefix.length - Math.min(removed, end - lineStart);
            lineStart += line.length + 1;
            return prefix + line.slice(removed);
        });
        const replacement = lines.join('\n');
        if (replacement === block)
            return;
        editor.setSelectionRange(firstLine, blockEnd);
        insertSqlText(editor, replacement);
        editor.setSelectionRange(newStart, newEnd, selectionDirection);
    }
    function enableSqlEditing(editor) {
        let tabMovesFocus = false;
        editor.addEventListener('blur', () => { tabMovesFocus = false; });
        editor.addEventListener('keydown', event => {
            if (editor.readOnly || event.defaultPrevented || event.isComposing ||
                event.ctrlKey || event.metaKey || event.altKey || event.key === 'Shift')
                return;
            if (event.key === 'Escape' && !event.shiftKey) {
                if (tabMovesFocus && !event.repeat) {
                    tabMovesFocus = false;
                    return;
                }
                event.preventDefault();
                tabMovesFocus = true;
                return;
            }
            const useNativeTab = tabMovesFocus;
            tabMovesFocus = false;
            if (event.key === 'Tab' && !useNativeTab) {
                event.preventDefault();
                indentSql(editor, event.shiftKey);
            }
        });
        editor.addEventListener('beforeinput', event => {
            tabMovesFocus = false;
            if (event.inputType !== 'insertLineBreak' || !event.cancelable ||
                event.defaultPrevented || event.isComposing || editor.readOnly)
                return;
            const caret = editor.selectionStart;
            const beforeCaret = editor.value.slice(sqlLineStart(editor.value, caret), caret);
            const indentation = beforeCaret.match(/^[ \t]+/);
            if (indentation) {
                event.preventDefault();
                insertSqlText(editor, '\n' + indentation[0]);
            }
        });
    }
    function cancelDrawing() {
        if (gesture?.type === 'link') {
            if ($('canvas').hasPointerCapture(gesture.pointerId)) $('canvas').releasePointerCapture(gesture.pointerId);
            gesture = null;
        }
        drawing = null;
        $('canvas').classList.remove('drawing-link');
        $('graph').querySelector('.draft-preview')?.remove();
        $('graph').querySelector('.draft-source')?.classList.remove('draft-source');
        $('draw-link').setAttribute('aria-pressed', 'false');
        $('draw-hint').hidden = true;
    }
    function startDrawing() {
        if (state.graphMode !== 'all') $('all-objects-tab').click();
        drawing = { source: null };
        $('canvas').classList.add('drawing-link');
        $('draw-link').setAttribute('aria-pressed', 'true');
        $('draw-instruction').textContent = 'Drag from a source card to a destination card, or select each in order.';
        $('draw-hint').hidden = false;
        $('canvas').focus({ preventScroll: true });
    }
    function pickDrawingSource(id) {
        drawing.source = id;
        $('draw-instruction').textContent = `From ${objects.get(id).name} · select the destination card.`;
        const node = $('graph-nodes').querySelector(`[data-object="${CSS.escape(id)}"]`);
        node.classList.add('draft-source');
    }
    function finishDrawing(target) {
        const source = drawing.source;
        cancelDrawing();
        draftEditor.openNew(source, target);
    }
    function previewDrawing(event) {
        const from = positions[layoutKey()][drawing.source];
        const centerY = from.y + graphCards.get(drawing.source).height / 2;
        const point = new DOMPoint(event.clientX, event.clientY).matrixTransform($('viewport').getScreenCTM().inverse());
        let path = $('graph-edges').querySelector('.draft-preview');
        if (!path) {
            path = svgEl('path', { class: 'draft-preview', 'marker-end': 'url(#arrow-draft)' });
            $('graph-edges').append(path);
        }
        path.setAttribute('d', `M${from.x + W / 2},${centerY} L${point.x},${point.y}`);
    }
    async function changeDraft(path, fields) {
        rememberDraft();
        await saveView(true);
        loadPayload(await api(path, fields), true);
    }
    function wire() {
        document.querySelector('.draft-tools').hidden = readonly;
        if (!readonly) draftEditor = setupDraftLinks({
            getObjects: () => objects, getLinks: () => draftLinks, startDrawing, cancelDrawing, toast,
            saveLink: fields => changeDraft('/api/draft-link', fields),
            removeLink: id => changeDraft('/api/remove-draft-link', { id }),
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && drawing && !document.querySelector('dialog[open]')) {
                event.preventDefault();
                cancelDrawing();
                $('draw-link').focus();
            }
        });
        $('new-object').hidden = readonly;
        if (!readonly) setupObjectEditor({
            api, getObjects: () => objects, inspectedObject,
            hasDraft: id => Object.hasOwn(editorDrafts, id),
            beforeApply: () => saveView(true),
            applied(next, id, created) {
                loadPayload(next, true);
                if (created) {
                    $('column-search').value = '';
                    focusObject(id);
                }
                toast(created ? 'Object created in the project.' : 'Definition updated.');
            },
            openSql() {
                setPanel('sql');
                $('sql-editor').focus();
                saveView();
            },
        });
        $('remove-object').addEventListener('click', openRemoval);
        $('cancel-removal').addEventListener('click', () => $('remove-dialog').close());
        $('remove-dialog').addEventListener('cancel', e => { if ($('cancel-removal').disabled) e.preventDefault(); });
        $('remove-dialog').addEventListener('close', () => {
            if ($('remove-dialog').open) return;
            removal = null;
            $('removal-impact').replaceChildren();
            $('removal-error').textContent = '';
            $('confirm-removal').disabled = true;
        });
        $('confirm-removal').addEventListener('click', confirmRemoval);
        $('root-select').addEventListener('change', e => { rememberDraft(); state.root = e.target.value; state.field = ''; state.focus = null; state.camera = null; selectedEdge = null; $('column-search').value = ''; renderAll(); fit(); saveView(); });
        $('field-select').addEventListener('change', e => { rememberDraft(); setField(e.target.value); state.focus = null; selectedEdge = null; activePanel = state.field ? 'lineage' : 'fields'; renderAll(); if (state.only)
            fit(); saveView(); });
        $('object-search').addEventListener('input', renderCatalog);
        $('column-search').addEventListener('input', renderColumns);
        $('object-list').addEventListener('click', e => { const b = e.target.closest('[data-object]'); if (b) {
            $('column-search').value = '';
            focusObject(b.dataset.object);
        } });
        $('column-list').addEventListener('click', e => { const b = e.target.closest('[data-column]'); if (b)
            chooseField(b.dataset.owner, b.dataset.column); });
        $('lineage-details').addEventListener('click', e => {
            const draft = e.target.closest('[data-edit-draft]');
            if (draft) draftEditor.openEdit(draft.dataset.editDraft);
            else {
                const jump = e.target.closest('[data-jump]');
                if (jump) focusObject(jump.dataset.jump, true);
            }
        });
        document.querySelectorAll('[data-kind]').forEach(b => b.addEventListener('click', () => { catalogKind = b.dataset.kind; document.querySelectorAll('[data-kind]').forEach(t => t.classList.toggle('active', t === b)); renderCatalog(); }));
        document.querySelectorAll('[data-panel]').forEach(b => b.addEventListener('click', () => { setPanel(b.dataset.panel); saveView(); }));
        const showRootGraph = () => {
            rememberDraft();
            const refit = state.graphMode === 'all' || state.only || !state.camera;
            state.graphMode = 'focused';
            state.field = '';
            state.focus = null;
            selectedEdge = null;
            activePanel = 'fields';
            renderAll();
            if (refit) fit();
            saveView();
        };
        $('make-root').addEventListener('click', () => {
            state.root = inspectedObject().id;
            state.camera = null;
            showRootGraph();
        });
        $('clear-selection').addEventListener('click', showRootGraph);
        document.querySelector('.brand').addEventListener('click', e => {
            e.preventDefault();
            if (state.graphMode === 'all') focusObject(null);
            else showRootGraph();
        });
        $('overview-tab').addEventListener('click', showRootGraph);
        $('all-objects-tab').addEventListener('click', () => {
            if (state.graphMode === 'all') return;
            rememberDraft();
            state.graphMode = 'all';
            state.camera = null;
            selectedEdge = null;
            activePanel = 'fields';
            renderAll();
            fit();
            saveView();
        });
        $('field-tab').addEventListener('click', () => {
            const columns = objects.get(state.root)?.columns || [];
            const last = state.lastColumn;
            const column = (last?.root === state.root && columns.find(c => c.name === last.name)) || columns[0];
            if (column) chooseField(state.root, column.name);
        });
        $('only-chain').addEventListener('change', e => { state.only = e.target.checked; renderAll(); fit(); saveView(); });
        $('show-conditions').addEventListener('change', e => { state.conditions = e.target.checked; renderAll(); if (state.only)
            fit(); saveView(); });
        $('show-rows').addEventListener('change', e => { state.rows = e.target.checked; renderAll(); if (state.only)
            fit(); saveView(); });
        $('direction-select').addEventListener('change', e => { state.direction = e.target.value; renderAll(); saveView(); });
        const toggle = () => { state.inspector = !state.inspector; syncControls(); requestAnimationFrame(fit); saveView(); };
        $('inspector-toggle').addEventListener('click', toggle);
        $('close-inspector').addEventListener('click', toggle);
        $('fit-graph').addEventListener('click', fit);
        $('auto-layout').addEventListener('click', () => { renderGraph(true); fit(); });
        $('fullscreen-graph').addEventListener('click', () => { state.wide = !state.wide; syncControls(); requestAnimationFrame(fit); saveView(); });
        $('zoom-in').addEventListener('click', () => zoom(1.2));
        $('zoom-out').addEventListener('click', () => zoom(1 / 1.2));
        $('zoom-reset').addEventListener('click', () => zoom(1 / (state.camera?.k || 1)));
        $('canvas').addEventListener('wheel', e => { e.preventDefault(); const b = $('canvas').getBoundingClientRect(); zoom(Math.exp(-e.deltaY * .0014), e.clientX - b.left, e.clientY - b.top); }, { passive: false });
        $('canvas').addEventListener('pointerdown', e => { if (!e.isPrimary || e.button !== 0 || e.target.closest('.zoom-controls'))
            return; const c = state.camera || { x: 0, y: 0, k: 1 }; gesture = { type: 'pan', startX: e.clientX, startY: e.clientY, x: c.x, y: c.y, moved: false }; $('canvas').setPointerCapture(e.pointerId); });
        $('canvas').addEventListener('pointermove', e => {
            if (!e.isPrimary) return;
            if (drawing?.source && gesture?.type !== 'pan') previewDrawing(e);
            if (!gesture)
                return;
            const dx = e.clientX - gesture.startX, dy = e.clientY - gesture.startY;
            if (Math.abs(dx) + Math.abs(dy) > 4)
                gesture.moved = true;
            if (gesture.type === 'pan') {
                state.camera = { ...state.camera, x: gesture.x + dx, y: gesture.y + dy };
                applyCamera();
            }
            else if (gesture.type === 'node' && gesture.moved) {
                positions[layoutKey()][gesture.id] = { x: gesture.x + dx / gesture.k, y: gesture.y + dy / gesture.k };
                cancelAnimationFrame(renderFrame);
                renderFrame = requestAnimationFrame(() => renderGraph());
            }
        });
        const pointerEnd = e => {
            if (!gesture || !e.isPrimary) return;
            const g = gesture;
            gesture = null;
            if ($('canvas').hasPointerCapture(e.pointerId)) $('canvas').releasePointerCapture(e.pointerId);
            if (g.type === 'link') {
                if (e.type === 'pointercancel') {
                    cancelDrawing();
                    return;
                }
                const node = document.elementFromPoint(e.clientX, e.clientY)?.closest('#graph-nodes .graph-node');
                const dest = objects.get(node?.dataset.object);
                if ((g.moved || g.hadSource) && dest?.columns.length && dest.kind !== 'missing') finishDrawing(dest.id);
            } else if (g.type === 'node' && !g.moved && e.type === 'pointerup') {
                focusObject(g.id);
            } else if (g.moved) saveView();
        };
        $('canvas').addEventListener('pointerup', pointerEnd);
        $('canvas').addEventListener('pointercancel', pointerEnd);
        $('canvas').addEventListener('keydown', e => { if (e.target !== $('canvas'))
            return; const steps = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] }; if (steps[e.key]) {
            e.preventDefault();
            const c = state.camera || { k: 1, x: 0, y: 0 };
            state.camera = { ...c, x: c.x + steps[e.key][0], y: c.y + steps[e.key][1] };
            applyCamera();
            saveView();
        } if (e.key === '+' || e.key === '=')
            zoom(1.2); if (e.key === '-')
            zoom(1 / 1.2); });
        $('save-project').addEventListener('click', async () => { if (offline) {
            await exportProject();
            return;
        } try {
            await saveView(true);
            toast(readonly ? 'View saved in this browser' : 'Project and graph view saved');
        }
        catch (_) { } });
        $('export-menu-button').addEventListener('click', () => { $('export-menu').hidden = !$('export-menu').hidden; });
        document.addEventListener('click', e => { if (!e.target.closest('#export-menu') && !e.target.closest('#export-menu-button'))
            $('export-menu').hidden = true; });
        $('export-json').addEventListener('click', () => { $('export-menu').hidden = true; exportProject(); });
        $('export-html').addEventListener('click', () => { $('export-menu').hidden = true; exportHTML(); });
        $('open-project').addEventListener('click', () => { $('export-menu').hidden = true; $('project-file').click(); });
        $('project-file').addEventListener('change', async (e) => { const file = e.target.files[0]; if (!file)
            return; try {
            rememberDraft();
            await saveView(true);
            const project = JSON.parse(await readFile(file));
            if (readonly) {
                if (!project.snapshot || project.format_version !== 1)
                    throw new Error('To open a project, choose a file that includes a graph snapshot.');
                loadPayload({ id: project.id, name: project.name, model: project.snapshot, draft_links: project.draft_links, view: project.view });
            }
            else {
                loadPayload(await api('/api/open', { project }));
            }
            toast('Project opened');
        }
        catch (err) {
            toast(err.message, true);
        }
        finally {
            e.target.value = '';
        } });
        $('import-button').addEventListener('click', openImport);
        $('sql-files').addEventListener('change', e => setImportFiles([...importFiles, ...e.target.files]));
        $('clear-import-files').addEventListener('click', () => setImportFiles([]));
        $('run-import').addEventListener('click', runImport);
        $('new-project').addEventListener('click', () => { $('export-menu').hidden = true; if (readonly) {
            toast('Use the local editor to create a project.');
            return;
        } $('new-dialog').showModal(); });
        $('create-project').addEventListener('click', async () => { try {
            rememberDraft();
            await saveView(true);
            const next = await api('/api/new', { name: $('new-project-name').value });
            $('new-dialog').close();
            loadPayload(next);
            toast('Project created. Import a table or view to get started.');
            openImport();
        }
        catch (e) {
            toast(e.message, true);
        } });
        $('drop-zone').addEventListener('dragover', e => { e.preventDefault(); $('drop-zone').classList.add('over'); });
        $('drop-zone').addEventListener('dragleave', () => $('drop-zone').classList.remove('over'));
        $('drop-zone').addEventListener('drop', e => { e.preventDefault(); $('drop-zone').classList.remove('over'); setImportFiles([...importFiles, ...e.dataTransfer.files]); });
        $('sql-editor').addEventListener('input', () => { rememberDraft(); $('sql-state').textContent = editorDrafts[editorObject] ? 'Draft · unapplied' : 'Saved definition'; });
        enableSqlEditing($('sql-editor'));
        enableSqlEditing($('import-text'));
        $('apply-sql').addEventListener('click', applySQL);
        $('sql-editor').addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            if (!readonly)
                applySQL();
        } });
        $('issues-button').addEventListener('click', showIssues);
        $('close-issues').addEventListener('click', () => $('issues-dialog').close());
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && payload) {
            rememberDraft();
            if (offline) {
                saveView(true).catch(() => { });
                return;
            }
            clearTimeout(saveTimer);
            if (!readonly)
                fetch('/api/view', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ view: viewSnapshot() }), keepalive: true }).catch(() => { });
        } });
        window.addEventListener('resize', () => { if (state && !state.camera)
            fit(); });
    }
    async function main() { try {
        wire();
        loadPayload(window.LINEAGE_BOOT || await api('/api/project'));
    }
    catch (e) {
        $('selection-description').textContent = 'Could not open the project';
        toast(e.message, true);
    } }
    main();
})();
