from __future__ import annotations

import copy
import json
import os
import threading
import time
import uuid
from pathlib import Path

from .draft_links import (
    current_draft_columns,
    draft_link_index,
    resolve_draft_endpoints,
    validated_draft_links,
)
from .engine import (
    DEFAULT_DATABASE,
    FORMAT_VERSION,
    Analyzer,
    ImportFeedback,
    import_sql,
)
from .removal import remaining_sql, removal_token


class Store:
    def __init__(self, filename: Path, example: Path):
        self.filename = filename
        self.lock = threading.RLock()
        self.analyzer = Analyzer()
        self.project = self.validate(json.loads((filename if filename.exists() else example).read_text(encoding='utf-8')))
        # The saved snapshot is displayed immediately, with no SQL re-execution.
        if 'snapshot' not in self.project:
            self.project['snapshot'] = self.analyzer.analyze(
                self.project['definitions'], self.project.get('root'),
                self.project.get('inserts', ()),
            )
        if not filename.exists(): self.write()

    @staticmethod
    def validate(project):
        if not isinstance(project, dict) or project.get('format_version') != FORMAT_VERSION:
            raise ValueError('Unsupported project format. Choose a version 1 .lineage.json file.')
        if not isinstance(project.get('definitions'), list):
            raise ValueError('The project has no list of SQL definitions.')
        # Rebuild trusted definitions from SQL, rather than trusting imported ASTs.
        definitions = []
        for entry in project['definitions']:
            parsed = Store.parse_saved_sql(entry, 'object definition')
            if any(statement['kind'] == 'insert' for statement in parsed):
                raise ValueError(
                    'An INSERT statement belongs in the project INSERT list.'
                )
            definitions.extend(parsed)
        if len({o['id'] for o in definitions}) != len(definitions):
            raise ValueError('The project contains multiple definitions for the same object.')
        project['definitions'] = definitions

        if 'inserts' in project:
            if not isinstance(project['inserts'], list):
                raise ValueError('The project INSERT list is invalid.')
            inserts = []
            for entry in project['inserts']:
                parsed = Store.parse_saved_sql(entry, 'INSERT statement')
                if len(parsed) != 1 or parsed[0]['kind'] != 'insert':
                    raise ValueError(
                        'The project INSERT list contains an invalid statement.'
                    )
                inserts.append(parsed[0])
            project['inserts'] = inserts
        if 'draft_links' in project:
            # saved plans can outlive an endpoint removed by a later sql edit
            project['draft_links'] = validated_draft_links(project['draft_links'])
        return project

    @staticmethod
    def parse_saved_sql(entry: dict, description: str) -> list[dict]:
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get('sql'), str)
            or not entry['sql']
        ):
            raise ValueError(f'The project contains an invalid {description}.')
        return import_sql(
            entry['sql'], entry.get('database', DEFAULT_DATABASE),
            entry.get('source', 'Project'), entry.get('name'),
            from_saved_project=True,
        )

    def write(self):
        self.filename.parent.mkdir(exist_ok=True, parents=True)
        self.project['saved_at'] = time.strftime('%Y-%m-%dT%H:%M:%S%z')
        payload = json.dumps(self.project, ensure_ascii=False, indent=2)
        temporary = self.filename.with_suffix('.tmp')
        temporary.write_text(payload, encoding='utf-8')
        os.replace(temporary, self.filename)

    def commit(self, candidate):
        old = self.project
        if candidate.get('draft_links') and candidate['snapshot'] is not old['snapshot']:
            candidate['draft_links'] = current_draft_columns(
                candidate['draft_links'], candidate['snapshot']
            )
        self.project = candidate
        try:
            self.write()
        except Exception:
            self.project = old
            raise

    def payload(self):
        with self.lock:
            return {
                'id': self.project['id'],
                'name': self.project['name'],
                'model': copy.deepcopy(self.project['snapshot']),
                'draft_links': copy.deepcopy(self.project.get('draft_links', [])),
                'view': copy.deepcopy(self.project.get('view', {})),
                'saved_at': self.project.get('saved_at'),
            }

    def save_draft_link(self, selection: dict) -> dict:
        with self.lock:
            links = list(self.project.get('draft_links', []))
            link = resolve_draft_endpoints(selection, self.project['snapshot'])
            if 'id' in selection:
                index = draft_link_index(links, selection['id'])
                links[index] = dict(link, id=selection['id'])
            else:
                links.append(dict(link, id=uuid.uuid4().hex))
            self.commit(dict(self.project, draft_links=validated_draft_links(links)))
            return self.payload()

    def remove_draft_link(self, link_id: str) -> dict:
        with self.lock:
            links = list(self.project.get('draft_links', []))
            del links[draft_link_index(links, link_id)]
            self.commit(dict(self.project, draft_links=links))
            return self.payload()

    def analyze_candidate(self, definitions, root, inserts=(), target_hints=None):
        model = self.analyzer.analyze(definitions, root, inserts, target_hints)
        errors = [i for i in model['issues'] if i['severity'] == 'error']
        if errors:
            error = ValueError('\n\n'.join(issue['message'] for issue in errors[:4]))
            error.issues = model['issues']
            raise error
        return model

    def edit(self, object_id, sql, database=None, name=None):
        with self.lock:
            old = next((o for o in self.project['definitions'] if o['id'] == object_id), None)
            if old is None: raise ValueError('Object not found.')
            incoming = import_sql(sql, database or old['database'], 'SQL editor', name or old['name'])
            if (
                len(incoming) != 1
                or incoming[0]['kind'] == 'insert'
                or incoming[0]['id'] != old['id']
            ):
                raise ValueError('The SQL editor updates one object at a time and requires the same name. Use Import SQL to add objects.')
            definitions = [incoming[0] if o['id'] == object_id else o for o in self.project['definitions']]
            model = self.analyze_candidate(
                definitions, self.project.get('root'), self.project.get('inserts', ())
            )
            candidate = copy.deepcopy(self.project)
            candidate['definitions'], candidate['snapshot'] = definitions, model
            self.commit(candidate)
            return self.payload()

    def remove_object(self, object_id: str, token: str) -> dict:
        with self.lock:
            if token != removal_token(self.project, object_id):
                raise ValueError(
                    'The project changed. Close and reopen the removal preview.'
                )
            candidate = copy.deepcopy(self.project)
            definitions, inserts = remaining_sql(candidate, object_id)
            candidate['definitions'] = definitions
            if 'inserts' in candidate:
                candidate['inserts'] = inserts
            root = candidate.get('root')
            model = self.analyze_candidate(
                definitions, None if root == object_id else root, inserts
            )
            candidate['snapshot'] = model
            candidate['root'] = model['root']
            view = candidate.setdefault('view', {})
            if view.get('root') == object_id:
                view.update(root=model['root'], field='')
                if view.get('graphMode') != 'all':
                    view['camera'] = None
            for field in ('focus', 'overviewFocus'):
                if view.get(field) == object_id:
                    view[field] = None
            columns = {
                obj['id']: {c['name'] for c in obj['columns']}
                for obj in model['objects']
            }
            root_columns = columns.get(view.get('root'), ())
            if view.get('field') and view['field'] not in root_columns:
                view['field'] = ''
            last = view.get('lastColumn')
            if last and last.get('name') not in columns.get(last.get('root'), ()):
                view.pop('lastColumn')
            view['collapsed'] = [i for i in view.get('collapsed', ()) if i != object_id]
            layouts = view.get('positions', {})
            for name in list(layouts):
                if name.startswith(object_id + '|'):
                    del layouts[name]
                else:
                    for stale_id in layouts[name].keys() - columns.keys():
                        del layouts[name][stale_id]
            self.commit(candidate)
            return self.payload()

    def import_files(self, files, database=DEFAULT_DATABASE, object_name=None):
        with self.lock:
            incoming = []
            feedback = ImportFeedback()
            for file in files:
                statements = import_sql(
                    file['text'], database, file['name'], object_name, feedback=feedback
                )
                incoming.extend(statements)
            definitions = {o['id']: o for o in self.project['definitions']}
            inserts = {
                (entry['database'], entry['sql']): entry
                for entry in self.project.get('inserts', ())
            }
            for entry in incoming:
                if entry['kind'] == 'insert':
                    inserts[entry['database'], entry['sql']] = entry
                else:
                    definitions[entry['id']] = entry
            definitions = list(definitions.values())
            insert_statements = list(inserts.values())
            model = self.analyze_candidate(
                definitions, self.project.get('root'), insert_statements,
                feedback.target_hints,
            )
            candidate = copy.deepcopy(self.project)
            candidate['definitions'], candidate['snapshot'] = definitions, model
            if insert_statements:
                candidate['inserts'] = insert_statements
            self.commit(candidate)
            insert_count = sum(entry['kind'] == 'insert' for entry in incoming)
            return dict(
                self.payload(),
                imported=len(incoming),
                import_summary={
                    'definitions': len(incoming) - insert_count,
                    'inserts': insert_count,
                    'skipped': dict(feedback.skipped),
                },
            )

    def replace(self, project):
        with self.lock:
            candidate = self.validate(copy.deepcopy(project))
            candidate['snapshot'] = self.analyze_candidate(
                candidate['definitions'], candidate.get('root'),
                candidate.get('inserts', ()),
            )
            self.filename.with_name('project.previous.json').write_text(json.dumps(self.project, ensure_ascii=False, indent=2),encoding='utf-8')
            self.commit(candidate)
            return self.payload()

    def create(self, name):
        from .engine import new_project
        project = new_project([], str(name or 'New project')[:200])
        project['id'] = uuid.uuid4().hex
        return self.replace(project)

    def save_view(self, view):
        with self.lock:
            if not isinstance(view,dict): raise ValueError('Invalid graph state.')
            candidate = copy.deepcopy(self.project)
            candidate['view'] = view
            if view.get('root') in {o['id'] for o in candidate['snapshot']['objects']}:
                candidate['root'] = view['root']
                candidate['snapshot']['root'] = view['root']
            self.commit(candidate)
            return {'saved_at': self.project['saved_at']}
