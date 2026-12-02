"""Browser-WASM adapter. SQL remains data passed to the existing parser."""
import copy
import json
import re
from pathlib import Path

from .engine import DEFAULT_DATABASE, digest
from .guided import describe_guided, guided_definition
from .removal import removal_preview
from .storage import Store

_store = None


def _dispatch(request_json):
    global _store
    request = json.loads(request_json)
    base = Path('/home/pyodide/atlas')
    (base / 'data').mkdir(exist_ok=True)
    filename = base / 'data/project.json'
    project = request['project']
    if _store is None:
        filename.write_text(json.dumps(project, ensure_ascii=False), encoding='utf-8')
        _store = Store(filename, filename)
    # The browser is authoritative, including view saves since the last analysis.
    # A failed browser persistence operation cannot leave the worker ahead of it.
    _store.project = copy.deepcopy(project)
    body, path = request.get('body') or {}, request['path']
    if path == '/api/edit':
        payload = _store.edit(body['object_id'], body['sql'])
    elif path == '/api/draft-link':
        payload = _store.save_draft_link(body)
    elif path == '/api/remove-draft-link':
        payload = _store.remove_draft_link(body.get('id'))
    elif path == '/api/guided-form':
        return json.dumps({'preview': describe_guided(project, body['object_id'])})
    elif path in ('/api/guided-preview', '/api/guided-apply'):
        editing = body.get('object_id')
        if editing:
            current = next(
                (o for o in project['definitions'] if o['id'] == editing), None
            )
            if not current or current['sql'] != body.get('original_sql'):
                raise ValueError('The saved SQL changed. Reopen the object form.')
        sql, database, object_id = guided_definition(project, body['form'], editing)
        token = digest([project['id'], sql, database, editing])
        if path == '/api/guided-preview':
            return json.dumps({
                'preview': {'sql': sql, 'database': database,
                            'object_id': object_id, 'token': token}
            })
        if body.get('token') != token:
            raise ValueError('The definition changed. Preview the T-SQL again.')
        if editing:
            payload = _store.edit(editing, sql, database=database)
        else:
            payload = _store.import_files(
                [{'name': 'Visual editor', 'text': sql}], database=database
            )
    elif path == '/api/removal-preview':
        preview = removal_preview(project, body['object_id'], _store.analyzer)
        return json.dumps({'preview': preview})
    elif path == '/api/remove-object':
        payload = _store.remove_object(body['object_id'], body['token'])
    elif path == '/api/import':
        payload = _store.import_files(
            body['files'],
            body.get('database', DEFAULT_DATABASE),
            body.get('object_name'),
        )
    elif path == '/api/open':
        payload = _store.replace(body['project'])
    elif path == '/api/new':
        payload = _store.create(body.get('name', 'New project'))
    else:
        raise ValueError('Unknown browser editor action: ' + path)
    return json.dumps({'project': _store.project, 'payload': payload}, ensure_ascii=False)


def dispatch(request_json):
    try:
        return _dispatch(request_json)
    except ValueError as error:
        # Expected SQL errors belong in the editor; omit Python internals and ANSI.
        message = re.sub(r'\x1b\[[0-9;]*m', '', str(error))
        return json.dumps({'error': message}, ensure_ascii=False)
