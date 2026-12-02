"""Describe removal against the same T-SQL lineage used by the graph."""

from collections import defaultdict

from .engine import Analyzer, digest, key


def removal_token(project: dict, object_id: str) -> str:
    # graph navigation does not invalidate a preview of the same sql
    return digest([
        project['id'], object_id,
        [(o['id'], o['database'], o['sql']) for o in project['definitions']],
        [(i['database'], i['sql']) for i in project.get('inserts', ())],
    ])


def remaining_sql(project: dict, object_id: str) -> tuple[list[dict], list[dict]]:
    definitions = [o for o in project['definitions'] if o['id'] != object_id]
    if len(definitions) == len(project['definitions']):
        raise ValueError('Choose a table or view with a saved definition.')
    inserts = [i for i in project.get('inserts', ()) if i['id'] != object_id]
    return definitions, inserts


def removal_preview(project: dict, object_id: str, analyzer: Analyzer) -> dict:
    definitions, surviving_inserts = remaining_sql(project, object_id)
    inserts = project.get('inserts', ())
    details = []
    model = analyzer.analyze(
        project['definitions'], project.get('root'), inserts, insert_details=details
    )
    after = analyzer.analyze(definitions, None, surviving_inserts)
    objects = {obj['id']: obj for obj in model['objects']}
    selected = objects[object_id]

    # an empty column tracks the source object and a star tracks its row count
    consumers = defaultdict(set)
    for edge in model['object_edges']:
        source, target = edge['source'], edge['target']
        if objects[target]['kind'] == 'view':
            consumers[source, None].add((target, None))
        consumers[source, None].add((target, '*'))
        consumers[source, '*'].add((target, '*'))
    for edge in model['column_edges']:
        source = (edge['source'], key(edge['source_column']))
        consumers[source].add((edge['target'], key(edge['target_column'])))

    def include_filters(owner, columns, rows):
        for row in rows:
            outputs = consumers[row['object'], key(row['column'])]
            outputs.add((owner, '*'))
            outputs.update((owner, key(name)) for name in columns)

    for obj in objects.values():
        if obj['kind'] == 'view':
            include_filters(obj['id'], [c['name'] for c in obj['columns']],
                            obj.get('row_dependencies', ()))
    for insert, detail in zip(inserts, details):
        include_filters(insert['id'], insert['target_columns'], detail.get('rows', ()))

    affected = {(object_id, None)}
    affected.update(ref for ref in consumers if ref[0] == object_id)
    # losing a source can invalidate a whole select, including other projections
    for obj in after['objects']:
        owner = obj['id']
        if owner == object_id or owner not in objects:
            continue
        columns = {key(c['name']): c for c in obj['columns']}
        for column in objects[owner]['columns']:
            name = key(column['name'])
            if column != columns.get(name):
                affected.add((owner, name))
    surviving_edges = {edge['id'] for edge in after['column_edges']}
    for edge in model['column_edges']:
        if edge['id'] not in surviving_edges:
            affected.add((edge['target'], key(edge['target_column'])))
    pending = list(affected)
    while pending:
        following = consumers.get(pending.pop(), set()) - affected
        affected.update(following)
        pending.extend(following)

    downstream = []
    for obj in sorted(objects.values(), key=lambda item: item['id']):
        if obj['id'] == object_id or obj['kind'] == 'missing':
            continue
        columns = [c['name'] for c in obj['columns']
                   if (obj['id'], key(c['name'])) in affected]
        if columns or (obj['kind'] == 'view' and (obj['id'], None) in affected):
            downstream.append({'name': obj['name'], 'kind': obj['kind'],
                               'columns': columns})

    mappings = []
    for insert, detail in zip(inserts, details):
        target_removed = insert['id'] == object_id
        inputs = {(source, None) for source in detail.get('sources', ())}
        inputs.update((e['source'], key(e['source_column']))
                      for e in detail.get('edges', ()))
        inputs.update((r['object'], key(r['column'])) for r in detail.get('rows', ()))
        if target_removed or inputs & affected:
            mappings.append({
                'target': insert['name'], 'columns': insert['target_columns'],
                'removed': target_removed, 'sql': insert['sql'],
            })

    return {
        'token': removal_token(project, object_id), 'name': selected['name'],
        'columns': [c['name'] for c in selected['columns']],
        'downstream': downstream, 'mappings': mappings,
        'errors': [i['message'] for i in after['issues'] if i['severity'] == 'error'],
    }
