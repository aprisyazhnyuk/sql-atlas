/* manual column connection editor */
'use strict';

function setupDraftLinks({ getObjects, getLinks, saveLink, removeLink, startDrawing, cancelDrawing, toast }) {
    const $ = id => document.getElementById(id);
    const dialog = $('draft-dialog');
    const listDialog = $('draft-list-dialog');
    const list = $('draft-list');
    const newButton = $('new-draft-link');
    const save = $('save-draft-link');
    const remove = $('delete-draft-link');
    const statusLabels = { draft: 'Draft', matched: 'Established by SQL', missing: 'Missing endpoint' };
    const statusNotes = {
        draft: 'The saved connection is waiting for matching SQL.',
        matched: 'SQL maps the saved source column to the destination column.',
        missing: 'Restore the saved object or column, or choose a replacement below.',
    };
    let editingId = null;
    let busy = false;
    const missingColumns = new Set();

    function availableObjects() {
        return [...getObjects().values()].filter(obj =>
            (obj.kind === 'table' || obj.kind === 'view') && obj.columns.length
        ).sort((a, b) => a.name.localeCompare(b.name));
    }
    function selectColumn(side, savedName = '') {
        const obj = getObjects().get($('draft-' + side).value);
        const select = $('draft-' + side + '-column');
        const columns = obj?.columns || [];
        const chosen = columns.find(c => c.name === savedName) || columns.find(c =>
            c.name.toLocaleLowerCase('ru') === savedName.toLocaleLowerCase('ru'));
        if (savedName && !chosen) missingColumns.add(side);
        const placeholder = savedName && !chosen ? 'Missing column · ' + savedName : 'Choose a column…';
        select.replaceChildren(new Option(placeholder, ''));
        for (const column of columns) select.add(new Option(column.name, column.name));
        select.value = chosen?.name || (columns.length === 1 && !missingColumns.has(side) ? columns[0].name : '');
        select.disabled = !columns.length;
    }
    function populateEndpoint(side, objectId, columnName, choices) {
        const select = $('draft-' + side);
        const available = choices.some(obj => obj.id === objectId);
        const savedObject = getObjects().get(objectId);
        let placeholder = 'Choose an object…';
        if (objectId && !available) {
            const reason = savedObject && savedObject.kind !== 'missing' ? 'No columns available' : 'Missing object';
            placeholder = reason + ' · ' + (savedObject?.name || objectId);
        }
        select.replaceChildren(new Option(placeholder, ''));
        for (const obj of choices) select.add(new Option(obj.name, obj.id));
        select.value = available ? objectId : '';
        selectColumn(side, columnName);
    }
    function showSavedStatus(link) {
        $('draft-saved-status').hidden = !link;
        if (!link) return;
        $('draft-status').textContent = statusLabels[link.status];
        $('draft-status').dataset.status = link.status;
        $('draft-status-note').textContent = statusNotes[link.status];
    }
    function refreshActions() {
        $('draft-fields').disabled = busy;
        save.disabled = busy || !['draft-source', 'draft-source-column', 'draft-target', 'draft-target-column']
            .every(id => $(id).value);
        remove.disabled = $('close-draft').disabled = $('cancel-draft').disabled = busy;
        $('draft-form').setAttribute('aria-busy', String(busy));
    }
    function openEditor(link, sourceId, targetId) {
        if (dialog.open) return;
        editingId = link?.id ?? null;
        missingColumns.clear();
        const choices = availableObjects();
        populateEndpoint('source', sourceId, link?.source_column, choices);
        populateEndpoint('target', targetId, link?.target_column, choices);
        $('draft-heading').textContent = link ? 'Edit connection' : 'New connection';
        $('draft-error').hidden = true;
        remove.hidden = !link;
        showSavedStatus(link);
        refreshActions();
        dialog.showModal();
        const firstEmpty = [...$('draft-fields').querySelectorAll('select')].find(select => !select.disabled && !select.value);
        (firstEmpty || (link ? $('draft-source-column') : save)).focus();
    }
    function openNew(sourceId, targetId) {
        openEditor(null, sourceId, targetId);
    }
    function openEdit(id) {
        const link = getLinks().find(item => item.id === id);
        if (link) openEditor(link, link.source, link.target);
        else toast('This draft connection is no longer in the project.', true);
    }
    function renderList() {
        const links = getLinks();
        const hasObjects = availableObjects().length > 0;
        newButton.disabled = !hasObjects;
        list.replaceChildren();
        if (!links.length) {
            const empty = document.createElement('div');
            empty.className = 'empty-note';
            empty.textContent = hasObjects ? 'No draft connections yet.' :
                'Create or import an object with columns to start a connection.';
            list.append(empty);
        }
        const objects = getObjects();
        for (const link of links) {
            const row = document.createElement('button');
            row.className = 'draft-list-item';
            row.dataset.editLink = link.id;
            const route = document.createElement('span');
            route.className = 'draft-route';
            const source = objects.get(link.source)?.name || link.source;
            const target = objects.get(link.target)?.name || link.target;
            route.textContent = source + '.' + link.source_column + ' → ' + target + '.' + link.target_column;
            const status = document.createElement('span');
            status.className = 'draft-status';
            status.dataset.status = link.status;
            status.textContent = statusLabels[link.status];
            row.append(route, status);
            list.append(row);
        }
    }
    function refresh() {
        if (listDialog.open && !dialog.open) renderList();
        if (dialog.open && editingId) showSavedStatus(getLinks().find(item => item.id === editingId));
    }
    async function commit(deleting) {
        if (busy || !dialog.open || (deleting ? !editingId : save.disabled)) return;
        busy = true;
        refreshActions();
        $('draft-error').hidden = true;
        try {
            let message;
            if (deleting) {
                await removeLink(editingId);
                message = 'Draft connection deleted.';
            } else {
                const fields = {
                    source: $('draft-source').value, source_column: $('draft-source-column').value,
                    target: $('draft-target').value, target_column: $('draft-target-column').value,
                };
                if (editingId) fields.id = editingId;
                await saveLink(fields);
                const saved = getLinks().find(link => link.source === fields.source && link.target === fields.target &&
                    link.source_column === fields.source_column && link.target_column === fields.target_column);
                message = saved?.status === 'matched' ? 'Connection saved · Established by SQL.' : 'Draft connection saved.';
            }
            dialog.close();
            toast(message);
        } catch (error) {
            $('draft-error').textContent = error.message || String(error);
            $('draft-error').hidden = false;
        } finally {
            busy = false;
            refreshActions();
        }
    }
    $('draw-link').onclick = () => {
        if ($('draw-link').getAttribute('aria-pressed') === 'true') cancelDrawing();
        else startDrawing();
    };
    $('cancel-drawing').onclick = cancelDrawing;
    $('manage-links').onclick = () => {
        if (listDialog.open) return;
        cancelDrawing();
        renderList();
        listDialog.showModal();
        (list.querySelector('[data-edit-link]') || (newButton.disabled ? $('close-draft-list') : newButton)).focus();
    };
    $('close-draft-list').onclick = () => listDialog.close();
    listDialog.addEventListener('close', () => { if (!listDialog.open) list.replaceChildren(); });
    newButton.onclick = () => openNew();
    list.onclick = event => {
        const row = event.target.closest('[data-edit-link]');
        if (row) openEdit(row.dataset.editLink);
    };
    for (const side of ['source', 'target']) {
        $('draft-' + side).onchange = () => selectColumn(side);
        $('draft-' + side + '-column').onchange = () => missingColumns.delete(side);
    }
    $('draft-fields').onchange = () => { $('draft-error').hidden = true; refreshActions(); };
    $('draft-form').onsubmit = event => { event.preventDefault(); commit(false); };
    remove.onclick = () => commit(true);
    $('close-draft').onclick = $('cancel-draft').onclick = () => { if (!busy) dialog.close(); };
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    dialog.addEventListener('close', () => {
        if (dialog.open) return;
        if (listDialog.open) {
            renderList();
            const editedRow = [...list.children].find(row => row.dataset.editLink === editingId);
            (editedRow || (newButton.disabled ? $('close-draft-list') : newButton)).focus();
        }
        editingId = null;
        for (const select of $('draft-fields').querySelectorAll('select')) select.replaceChildren();
        $('draft-error').textContent = $('draft-status').textContent = $('draft-status-note').textContent = '';
        $('draft-error').hidden = $('draft-saved-status').hidden = true;
    });
    return { openNew, openEdit, refresh };
}
