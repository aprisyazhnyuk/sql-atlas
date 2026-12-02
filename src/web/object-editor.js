/* guided table and view definitions */
'use strict';

function setupObjectEditor({ api, getObjects, inspectedObject, hasDraft, beforeApply, applied, openSql }) {
    const $ = id => document.getElementById(id);
    const dialog = $('guided-dialog');
    const fields = $('guided-fields');
    const rows = $('guided-columns');
    let session;

    function invalidatePreview() {
        session.preview = null;
        $('apply-guided').disabled = true;
        $('guided-result').hidden = true;
        $('guided-preview').textContent = '';
        $('guided-error').hidden = true;
    }
    function showError(error) {
        $('guided-error').textContent = error.message;
        $('guided-error').hidden = false;
    }
    function sourceColumns() {
        return getObjects().get($('guided-source').value)?.columns || [];
    }
    function field(row, key, label, control) {
        const wrapper = document.createElement('label');
        wrapper.textContent = label;
        control.dataset.columnInput = key;
        control.className = 'plain-input';
        wrapper.append(control);
        row.append(wrapper);
        return control;
    }
    function appendColumn(values = {}) {
        const row = document.createElement('div');
        row.className = 'guided-row';
        if ($('guided-kind').value === 'table') {
            const name = field(row, 'name', 'Column name', document.createElement('input'));
            name.value = values.name || '';
            const type = field(row, 'type', 'SQL Server type', document.createElement('input'));
            type.value = values.type ?? 'int';
            type.placeholder = 'decimal(12, 2)';
            const nulls = field(row, 'nullability', 'Nullability', document.createElement('select'));
            nulls.add(new Option('Database default', ''));
            nulls.add(new Option('Allow NULL', 'null'));
            nulls.add(new Option('NOT NULL', 'not null'));
            nulls.value = values.nullability || '';
        } else {
            const available = sourceColumns();
            const used = new Set(Array.from(rows.querySelectorAll('select'), select => select.value));
            const source = field(row, 'name', 'Source column', document.createElement('select'));
            for (const column of available) source.add(new Option(column.name, column.name));
            source.value = values.name || (available.find(c => !used.has(c.name)) || available[0])?.name || '';
            const alias = field(row, 'alias', 'Output alias', document.createElement('input'));
            alias.value = values.alias || '';
            alias.placeholder = 'Use source name';
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'button small remove-action';
        remove.dataset.removeColumn = '';
        remove.setAttribute('aria-label', 'Remove column from definition');
        remove.textContent = 'Remove';
        remove.onclick = () => {
            row.remove();
            invalidatePreview();
            $('add-guided-column').focus();
        };
        row.append(remove);
        rows.append(row);
        return row;
    }
    function readColumns() {
        return Array.from(rows.children, row => Object.fromEntries(
            Array.from(row.querySelectorAll('[data-column-input]'), el => [el.dataset.columnInput, el.value])
        ));
    }
    function readForm() {
        const form = { columns: readColumns() };
        for (const name of ['kind', 'database', 'schema', 'name']) form[name] = $('guided-' + name).value;
        if (form.kind === 'view') form.source_id = $('guided-source').value;
        return form;
    }
    function populateColumns(columns = []) {
        const isView = $('guided-kind').value === 'view';
        $('guided-source-block').hidden = !isView;
        $('add-guided-column').disabled = isView && !sourceColumns().length;
        rows.replaceChildren();
        for (const column of columns) appendColumn(column);
        if (!columns.length && !$('add-guided-column').disabled) appendColumn();
    }
    function showFields(form) {
        for (const name of ['kind', 'database', 'schema', 'name']) {
            const el = $('guided-' + name);
            el.value = form[name];
            el.disabled = !!session.object;
        }
        const sources = [...getObjects().values()].filter(o =>
            o.id !== session.object?.id && o.kind !== 'missing' && o.columns.length && o.name.split('.').length === 3);
        sources.sort((a, b) => a.name.localeCompare(b.name));
        const select = $('guided-source');
        select.replaceChildren(new Option('Choose a source…', ''));
        for (const source of sources) select.add(new Option(source.name, source.id));
        select.value = form.source_id || '';
        select.disabled = !!form.source_locked;
        const note = $('guided-source-note');
        note.hidden = sources.length > 0 && !form.source_locked;
        note.textContent = form.source_locked
            ? 'The source is fixed so its existing SQL clauses are preserved.'
            : 'Create or import a source with known columns first.';
        populateColumns(form.columns);
        fields.hidden = false;
        $('preview-guided').hidden = $('apply-guided').hidden = false;
    }
    async function open(object) {
        const request = { object, preview: null, applying: false };
        session = request;
        rows.replaceChildren();
        fields.hidden = true;
        fields.disabled = false;
        $('guided-fallback').hidden = true;
        $('preview-guided').hidden = $('apply-guided').hidden = true;
        $('preview-guided').disabled = false;
        $('close-guided').disabled = $('cancel-guided').disabled = false;
        invalidatePreview();
        $('guided-loading').hidden = !object;
        $('guided-heading').textContent = object ? 'Edit ' + object.name : 'New object';
        dialog.showModal();
        try {
            const current = inspectedObject();
            let form;
            if (!object) {
                form = { kind: 'table', database: current?.name.split('.')[0] ||
                         $('import-database').value.trim() || 'FINANCE', schema: 'dbo', name: '',
                         source_id: current?.kind !== 'missing' ? current?.id : '', columns: [] };
            } else if (hasDraft(object.id)) {
                form = { supported: false, reason: 'This object has an unapplied SQL draft. Open the SQL editor to continue editing it.' };
            } else {
                form = await api('/api/guided-form', { object_id: object.id });
            }
            if (session !== request || !dialog.open) return;
            $('guided-loading').hidden = true;
            if (form.supported === false) {
                $('guided-reason').textContent = form.reason;
                $('guided-fallback').hidden = false;
                $('guided-open-sql').focus();
                return;
            }
            showFields(form);
            (object ? rows.querySelector('input, select') : $('guided-name'))?.focus();
        }
        catch (error) {
            if (session !== request || !dialog.open) return;
            $('guided-loading').hidden = true;
            showError(error);
        }
    }
    async function preview() {
        const request = session;
        invalidatePreview();
        fields.disabled = $('preview-guided').disabled = true;
        try {
            const body = { form: readForm(), object_id: request.object?.id, original_sql: request.object?.sql };
            const result = await api('/api/guided-preview', body);
            if (session !== request || !dialog.open) return;
            request.preview = { body, result };
            $('guided-preview-heading').textContent = 'T-SQL preview · ' + result.database;
            $('guided-preview').textContent = result.sql;
            $('guided-result').hidden = false;
            $('apply-guided').disabled = false;
            $('guided-result').scrollIntoView({ block: 'nearest' });
        }
        catch (error) {
            if (session === request && dialog.open) showError(error);
        }
        finally {
            if (session === request) fields.disabled = $('preview-guided').disabled = false;
        }
    }
    async function apply() {
        const request = session;
        if (!request?.preview || request.applying) return;
        const { body, result } = request.preview;
        request.applying = true;
        fields.disabled = $('apply-guided').disabled = $('preview-guided').disabled = true;
        $('close-guided').disabled = $('cancel-guided').disabled = true;
        try {
            await beforeApply();
            const next = await api('/api/guided-apply', { ...body, token: result.token });
            dialog.close();
            applied(next, result.object_id, !request.object);
        }
        catch (error) {
            showError(error);
        }
        finally {
            request.applying = false;
            fields.disabled = $('preview-guided').disabled = false;
            $('close-guided').disabled = $('cancel-guided').disabled = false;
        }
    }
    $('new-object').onclick = () => open(null);
    $('edit-object').onclick = () => open(inspectedObject());
    $('guided-kind').onchange = () => populateColumns();
    $('guided-source').onchange = () => {
        const names = new Set(sourceColumns().map(column => column.name));
        populateColumns(readColumns().filter(column => names.has(column.name)));
    };
    $('add-guided-column').onclick = () => {
        const row = appendColumn();
        invalidatePreview();
        row.querySelector('input, select').focus();
    };
    fields.oninput = fields.onchange = invalidatePreview;
    $('preview-guided').onclick = preview;
    $('apply-guided').onclick = apply;
    $('guided-open-sql').onclick = () => { dialog.close(); openSql(); };
    $('close-guided').onclick = $('cancel-guided').onclick = () => dialog.close();
    dialog.addEventListener('cancel', event => { if (session?.applying) event.preventDefault(); });
    dialog.addEventListener('close', () => {
        if (dialog.open) return;
        session = null;
        rows.replaceChildren();
        $('guided-source').replaceChildren();
        $('guided-preview').textContent = $('guided-reason').textContent = $('guided-error').textContent = '';
        $('guided-heading').textContent = 'New object';
        $('guided-preview-heading').textContent = 'T-SQL preview';
    });
}
