"""Guided table and single-source view definitions for the offline editor."""
from __future__ import annotations

import re

from .engine import DIALECT, exp, import_sql, key, qualified_name, sqlglot

# match only syntax the form can reproduce inside the editable part
_IDENT = r'(?:\[(?:[^\]]|\]\])+\]|"(?:[^"]|"")+"|[a-z_@#][\w@$#]*)'
_PATH = rf'{_IDENT}(?:\s*\.\s*{_IDENT}){{0,2}}'
_TYPE = r'[a-z][a-z0-9_]*(?:\s*\(\s*(?:max|[0-9]+)(?:\s*,\s*[0-9]+)?\s*\))?'
_TABLE = re.compile(rf'\s*create\s+table\s+{_PATH}\s*\(', re.I)
_COLUMN = re.compile(
    rf'\s*(?P<name>{_IDENT})\s+(?P<type>{_TYPE})'
    r'(?:\s+(?P<nullability>not\s+null|null))?\s*(?P<end>[,)])', re.I
)
_VIEW = re.compile(
    rf'\s*(?:create(?:\s+or\s+alter)?|alter)\s+view\s+{_PATH}'
    r'\s+as\s+(?P<select>select)\b',
    re.I,
)
_MODIFIERS = re.compile(
    r'(?:\s+(?:distinct|all))?'
    r'(?:\s+top\s*(?:\(\s*\d+\s*\)|\d+)(?:\s+percent)?(?:\s+with\s+ties)?)?\s*',
    re.I,
)
_PROJECTION = rf'{_IDENT}(?:\s*\.\s*{_IDENT})?(?:\s+(?:as\s+)?{_IDENT})?'
_PROJECTIONS = re.compile(rf'\s*{_PROJECTION}(?:\s*,\s*{_PROJECTION})*\s*', re.I)
_SCALAR_TYPES = set(
    'bigint bit date datetime image int money ntext real rowversion smalldatetime '
    'smallint smallmoney sql_variant text timestamp tinyint uniqueidentifier xml '
    'geography geometry hierarchyid'.split()
)
_SIZE_LIMITS = {
    'binary': 8000, 'varbinary': 8000, 'char': 8000, 'varchar': 8000,
    'nchar': 4000, 'nvarchar': 4000, 'float': 53,
}


def _data_type(value: str) -> str:
    match = re.fullmatch(
        r'([a-z][a-z0-9_]*)(?:\s*\(\s*(max|[0-9]{1,5})'
        r'(?:\s*,\s*([0-9]{1,5}))?\s*\))?', str(value).strip().lower(),
    )
    if match:
        name, size, scale = match.groups()
        if name in _SCALAR_TYPES and size is None:
            return name
        if name in _SIZE_LIMITS and scale is None:
            if size is None:
                return name
            if size == 'max' and name in ('varchar', 'nvarchar', 'varbinary'):
                return f'{name}(max)'
            if size.isdigit() and 1 <= int(size) <= _SIZE_LIMITS[name]:
                return f'{name}({size})'
        if name in ('time', 'datetime2', 'datetimeoffset') and scale is None:
            if size is None:
                return name
            if size.isdigit() and int(size) <= 7:
                return f'{name}({size})'
        if name in ('decimal', 'numeric'):
            if size is None:
                return name
            if size.isdigit() and 1 <= int(size) <= 38:
                if scale is None:
                    return f'{name}({size})'
                if int(scale) <= int(size):
                    return f'{name}({size}, {scale})'
    raise ValueError('Use a supported SQL Server data type, such as int, '
                     'nvarchar(80), or decimal(12, 2).')


def _identifier(value: str, *, object_part: bool = False) -> str:
    if (not isinstance(value, str) or not value.strip()
            or value != value.strip() or len(value.encode('utf-16-le')) > 256
            or any(ord(c) < 32 for c in value)):
        raise ValueError('Enter an identifier of 1 to 128 characters without '
                         'outer spaces or control characters.')
    if object_part and '.' in value:
        raise ValueError('Enter database, schema and object names separately. '
                         'Atlas requires each part to be free of dots.')
    return '[' + value.replace(']', ']]') + ']'


def _unquote(value: str) -> str:
    if value[0] == '[':
        return value[1:-1].replace(']]', ']')
    if value[0] == '"':
        return value[1:-1].replace('""', '"')
    return value


def _source(project: dict, source_id: str) -> dict:
    for obj in project['snapshot']['objects']:
        if obj['id'] == source_id and obj['kind'] in ('table', 'view'):
            if len(obj['name'].split('.')) != 3 or not obj.get('columns'):
                break
            return obj
    raise ValueError('Choose a defined source with known columns and a '
                     'database.schema.object name.')


def _table_parts(sql: str) -> tuple[list[dict], str, str]:
    header = _TABLE.match(sql)
    if header:
        columns = []
        position = header.end()
        while match := _COLUMN.match(sql, position):
            columns.append({
                'name': _unquote(match['name']),
                'type': _data_type(match['type']),
                'nullability': ' '.join((match['nullability'] or '').lower().split()),
            })
            position = match.end()
            if match['end'] == ')':
                if re.fullmatch(r'\s*;?\s*', sql[position:]):
                    return columns, sql[:header.end()], sql[position - 1:]
                break
    raise ValueError('This table uses SQL outside the column form, such as a '
                     'constraint, default, comment, or storage option.')


def _view_parts(project: dict, entry: dict) -> tuple[dict, str, str]:
    sql = entry['sql']
    header = _VIEW.match(sql)
    if not header:
        raise ValueError('Use the SQL editor for standalone SELECTs or views with '
                         'a custom header or explicit output column list.')
    query_start = header.start('select')
    query = sqlglot.parse_one(sql[query_start:], read=DIALECT)
    supported = {
        'expressions', 'from_', 'limit', 'distinct', 'where', 'order', 'offset',
    }
    if (not isinstance(query, exp.Select) or not query.args.get('from_')
            or any(v for k, v in query.args.items() if k not in supported)
            or list(query.find_all(exp.Select)) != [query]):
        raise ValueError('The view form supports a single source. Use the SQL '
                         'editor for joins, subqueries, grouping, or set operations.')
    table = query.args['from_'].this
    table_fields = {'this', 'db', 'catalog', 'alias', 'hints'}
    if (not isinstance(table, exp.Table) or not isinstance(table.this, exp.Identifier)
            or any(v for k, v in table.args.items() if k not in table_fields)
            or table.alias_column_names):
        raise ValueError('The view form requires a named source table or view.')
    source = _source(project, key(qualified_name(table, entry['database'])))
    source_columns = {key(c['name']): c['name'] for c in source['columns']}
    columns = []
    for projection in query.expressions:
        column = projection.unalias()
        if (not isinstance(column, exp.Column) or column.is_star
                or key(column.name) not in source_columns):
            raise ValueError('Use the SQL editor for expressions, wildcards, '
                             'or columns missing from the source definition.')
        columns.append({'name': source_columns[key(column.name)],
                        'alias': projection.alias})
    # parsed offsets distinguish modifiers from column names such as top10qty
    start = query.expressions[0].unalias().parts[0].meta.get('start')
    if start is None:
        raise ValueError('Open the SQL editor to preserve the original select list.')
    list_start = query_start + start
    from_token = next(
        (t for t in sqlglot.tokenize(sql, read=DIALECT) if t.token_type.name == 'FROM'),
        None,
    )
    if (not from_token or not _MODIFIERS.fullmatch(sql[header.end():list_start])
            or not _PROJECTIONS.fullmatch(sql[list_start:from_token.start])):
        raise ValueError('The select list contains syntax or comments that '
                         'require the SQL editor.')
    source_sql = sql[from_token.end + 1:]
    locked = not re.fullmatch(rf'\s*{_PATH}\s*;?\s*', source_sql, re.I)
    fields = {'source_id': source['id'], 'source_locked': locked, 'columns': columns}
    return fields, sql[:list_start].rstrip(), sql[from_token.start:]


def _describe(project: dict, object_id: str) -> tuple[dict, str, str, dict]:
    entry = next((o for o in project['definitions'] if o['id'] == object_id), None)
    if entry is None:
        raise ValueError('This object has no saved definition.')
    parts = entry['name'].split('.', 2)
    form = dict(zip(('database', 'schema', 'name'), parts))
    form.update(kind=entry['kind'], columns=[])
    try:
        if len(entry['name'].split('.')) != 3:
            raise ValueError('This object has a dot inside a name component.')
        for part in parts:
            _identifier(part, object_part=True)
        if entry['kind'] == 'table':
            form['columns'], prefix, suffix = _table_parts(entry['sql'])
        else:
            fields, prefix, suffix = _view_parts(project, entry)
            form.update(fields)
        for column in form['columns']:
            _identifier(column['name'])
            if column.get('alias'):
                _identifier(column['alias'])
    except ValueError as exc:
        return dict(form, supported=False, reason=str(exc)), '', '', entry
    return dict(form, supported=True), prefix, suffix, entry


def describe_guided(project: dict, object_id: str) -> dict:
    """Describe editable fields or explain why the full SQL editor is needed."""
    return _describe(project, object_id)[0]


def _validate_order(query: exp.Select, before: list[dict], after: list[dict]) -> None:
    order = query.args.get('order')
    if not order:
        return
    # an unchanged order by can bind to a different column after a projection edit
    old, new = [
        {key(c.get('alias') or c['name']): key(c['name']) for c in columns}
        for columns in (before, after)
    ]
    message = ('Keep the column used by ORDER BY, or change the ordering '
               'in the SQL editor.')
    for term in order.expressions:
        if isinstance(term.this, exp.Literal) and term.this.is_int:
            index = int(term.this.this) - 1
            if (not 0 <= index < min(len(before), len(after))
                    or key(before[index]['name']) != key(after[index]['name'])):
                raise ValueError(message)
        for column in term.find_all(exp.Column):
            name = key(column.name)
            source_name = name if column.table else old.get(name, name)
            if not column.table and source_name != new.get(name, name):
                raise ValueError(message)
            if query.args.get('distinct') and source_name not in new.values():
                raise ValueError(message)


def guided_definition(
    project: dict, form: dict, object_id: str | None = None
) -> tuple[str, str, str]:
    """Preview one definition without modifying the project."""
    kind = form.get('kind')
    if kind not in ('table', 'view'):
        raise ValueError('Choose a table or view.')
    target_fields = ('database', 'schema', 'name')
    names = [form.get(k, '') for k in target_fields]
    _, schema, name = [_identifier(n, object_part=True) for n in names]
    target_id = key('.'.join(names))
    context = names[0]
    old, entry = {}, {}
    if object_id is not None:
        old, prefix, suffix, entry = _describe(project, object_id)
        if not old['supported']:
            raise ValueError(old['reason'])
        if kind != old['kind'] or names != [old[k] for k in target_fields]:
            raise ValueError('Keep the original object name and kind when editing.')
        context = entry['database']
    else:
        if any(o['id'] == target_id for o in project['definitions']):
            raise ValueError('A definition with this name already exists. '
                             'Open it to edit.')
        if kind == 'table':
            prefix, suffix = f'create table {schema}.{name} (', ');'
        else:
            prefix, suffix = f'create view {schema}.{name} as\nselect', ''
    rows = form.get('columns')
    if not isinstance(rows, list) or not rows or any(not isinstance(r, dict)
                                                     for r in rows):
        raise ValueError('Include at least one column.')
    if kind == 'view':
        source_id = form.get('source_id')
        if source_id == target_id:
            raise ValueError('Choose a different source. A view cannot select itself.')
        if old.get('source_locked') and source_id != old['source_id']:
            raise ValueError('Keep the existing source to preserve its SQL clauses.')
        source = _source(project, source_id)
        available = {key(c['name']): c['name'] for c in source['columns']}
        if source_id != old.get('source_id'):
            parts = source['name'].split('.')
            if key(parts[0]) == key(context):
                parts = parts[1:]
            source_name = '.'.join(_identifier(p, object_part=True) for p in parts)
            suffix = f'from {source_name};'
    lines, used = [], set()
    for row in rows:
        column = row.get('name')
        sql_name = _identifier(column)
        output_name = column
        if kind == 'table':
            nullability = row.get('nullability', '')
            if nullability not in ('', 'null', 'not null'):
                raise ValueError('Choose NULL, NOT NULL, or the database default.')
            line = sql_name + ' ' + _data_type(row.get('type'))
            if nullability:
                line += ' ' + nullability
        else:
            if key(column) not in available:
                raise ValueError(f'The source has no column named {column}.')
            alias = row.get('alias', '')
            line = _identifier(available[key(column)])
            if alias:
                line += ' as ' + _identifier(alias)
                output_name = alias
        if key(output_name) in used:
            raise ValueError(f'Each output column needs a unique name. '
                             f'Check {output_name}.')
        used.add(key(output_name))
        lines.append('    ' + line)
    if old and rows == old['columns'] and form.get('source_id') == old.get('source_id'):
        return entry['sql'], context, target_id
    if kind == 'view' and old.get('source_locked'):
        _validate_order(sqlglot.parse_one(entry['query'], read=DIALECT),
                        old['columns'], rows)
    sql = prefix + '\n' + ',\n'.join(lines) + '\n' + suffix
    parsed = import_sql(sql, context, 'Visual editor')
    if len(parsed) != 1 or parsed[0]['id'] != target_id or parsed[0]['kind'] != kind:
        raise ValueError(
            'Atlas resolves this SQL to a different object. Choose a different name.'
        )
    return sql, context, target_id
