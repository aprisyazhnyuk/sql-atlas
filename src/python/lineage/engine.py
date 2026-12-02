from __future__ import annotations

import copy
import hashlib
import json
import re
import sys
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

VENDOR = Path(__file__).resolve().parent.parent / '.vendor'
if VENDOR.exists():
    sys.path.insert(0, str(VENDOR))

import sqlglot
from sqlglot import exp
from sqlglot.errors import ErrorLevel
from sqlglot.optimizer.qualify import qualify
from sqlglot.optimizer.scope import build_scope, find_all_in_scope, Scope
from sqlglot.tokens import Token, TokenType

DIALECT = 'tsql'
FORMAT_VERSION = 1
DEFAULT_DATABASE = 'FINANCE'
DEFAULT_SCHEMA = 'dbo'


def key(value: str) -> str:
    return value.casefold()


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:20]


def batches(sql: str) -> list[str]:
    """Split SSMS GO batches, except inside quoted text / comments / identifiers."""
    result, current = [], []
    state, depth = '', 0
    for line in sql.replace('\r\n', '\n').replace('\r', '\n').splitlines(keepends=True):
        if not state and re.fullmatch(r'\s*GO(?:\s+\d+)?\s*(?:--[^\n]*)?\n?', line, re.I):
            if ''.join(current).strip():
                result.append(''.join(current).strip())
            current = []
            continue
        current.append(line)
        i = 0
        while i < len(line):
            c, pair = line[i], line[i:i+2]
            if state == 'block':
                if pair == '/*': depth += 1; i += 2; continue
                if pair == '*/':
                    depth -= 1
                    if not depth: state = ''
                    i += 2; continue
            elif state:
                close = ']' if state == '[' else state
                if c == close:
                    if i+1 < len(line) and line[i+1] == close:
                        i += 2; continue
                    state = ''
            else:
                if pair == '--': break
                if pair == '/*': state, depth = 'block', 1; i += 2; continue
                if c in "'\"[": state = c
            i += 1
    if ''.join(current).strip(): result.append(''.join(current).strip())
    if state: raise ValueError('Unterminated SQL string, bracketed identifier, or comment.')
    return result


def check_statement_boundary(
    tokens: list[Token], source: str, *, permission_list: bool = False
) -> None:
    # check text that would otherwise be skipped without parsing
    starters = {
        'ALTER', 'BEGIN', 'COMMAND', 'CREATE', 'DECLARE', 'DELETE', 'DROP',
        'EXECUTE', 'GRANT', 'INSERT', 'MERGE', 'REVOKE', 'SELECT', 'SET',
        'TRUNCATE', 'UPDATE', 'USE',
    }
    depth = 0
    previous = None
    for token in tokens:
        kind = token.token_type
        if permission_list:
            # grant and deny may list command names before the grantee
            if kind in (TokenType.VAR, TokenType.FROM):
                permission_list = token.text.upper() not in ('TO', 'FROM')
            continue
        if kind == TokenType.L_PAREN:
            depth += 1
        elif kind == TokenType.R_PAREN:
            depth -= 1
        elif depth == 0 and previous not in (TokenType.DOT, TokenType.PARAMETER):
            is_deny = kind == TokenType.VAR and token.text.upper() == 'DENY'
            is_grant_option = kind == TokenType.GRANT and previous == TokenType.WITH
            if (kind.name in starters or is_deny) and not is_grant_option:
                raise ValueError(
                    f'{source} contains another statement starting with {token.text}. '
                    'Separate statements with a semicolon or put GO on its own line.'
                )
        previous = kind


def parse_table_sql(sql: str, source: str | None = None) -> str:
    # ssms filegroups and table constraints do not contribute column lineage
    tokens = sqlglot.tokenize(sql, read=DIALECT)
    opening = next(
        (i for i, token in enumerate(tokens) if token.token_type == TokenType.L_PAREN),
        None,
    )
    if opening is None:
        return sql
    chunks, depth, start = [], 0, tokens[opening].end + 1
    for index in range(opening, len(tokens)):
        token = tokens[index]
        if token.token_type == TokenType.L_PAREN:
            depth += 1
        elif token.token_type == TokenType.R_PAREN:
            depth -= 1
            if depth == 0:
                chunks.append(sql[start:token.start])
                suffix = tokens[index + 1:]
                if source is not None and suffix:
                    if suffix[0].text.upper() not in (
                        'ON', 'TEXTIMAGE_ON', 'FILESTREAM_ON', 'WITH', 'AS',
                    ):
                        raise ValueError(
                            f'{source} has unexpected text after CREATE TABLE. '
                            'Separate statements with a semicolon or a GO line.'
                        )
                    check_statement_boundary(suffix, source)
                break
        elif token.token_type == TokenType.COMMA and depth == 1:
            chunks.append(sql[start:token.start])
            start = token.end + 1
    else:
        if source is not None:
            raise ValueError(
                f'{source} has a CREATE TABLE missing a closing parenthesis.'
            )
    constraint = r'\s*(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|INDEX|PERIOD)\b'
    columns = [chunk for chunk in chunks if not re.match(constraint, chunk, re.I)]
    return sql[:tokens[opening].end + 1] + ','.join(columns) + ')'


def qualified_name(
    table: exp.Table, database: str, schema: str = DEFAULT_SCHEMA
) -> str:
    return '.'.join(p for p in (table.catalog or database, table.db or schema, table.name) if p)


def column_type(column: exp.ColumnDef) -> str:
    value = column.args.get('kind')
    return value.sql(dialect=DIALECT) if value else 'UNKNOWN'


class InsertColumnCountError(ValueError):
    """The SELECT projection count differs from the INSERT target list."""


def validate_insert_count(name: str, targets: int, projections: int) -> None:
    if targets != projections:
        columns = 'column' if targets == 1 else 'columns'
        expressions = 'expression' if projections == 1 else 'expressions'
        raise InsertColumnCountError(
            f'INSERT into {name} has {targets} target {columns} '
            f'but {projections} SELECT {expressions}.'
        )


def parse_insert(statement: exp.Insert, sql: str, database: str, source: str) -> dict:
    target = statement.this
    query = statement.expression
    if not isinstance(query, exp.Query) or any(
        value for arg, value in statement.args.items()
        if arg not in ('this', 'expression', 'with_')
    ):
        raise ValueError(f'{source}: Only INSERT INTO … SELECT is supported.')
    if (
        not isinstance(target, exp.Schema)
        or not isinstance(target.this, exp.Table)
        or not target.expressions
        or not all(isinstance(col, exp.Identifier) for col in target.expressions)
    ):
        raise ValueError(
            f'{source}: INSERT INTO … SELECT requires a target column list.'
        )

    name = qualified_name(target.this, database)
    columns = [col.name for col in target.expressions]
    if len(set(map(key, columns))) != len(columns):
        raise ValueError(f'INSERT into {name} lists a target column more than once.')
    if not any(projection.is_star for projection in query.selects):
        validate_insert_count(name, len(columns), len(query.selects))
    if cte := statement.args.get('with_'):
        query = query.copy()
        query.set('with_', cte.copy())
    return {
        'id': key(name),
        'name': name,
        'kind': 'insert',
        'database': database,
        'sql': sql,
        'query': query.sql(dialect=DIALECT),
        'target_columns': columns,
        'source': source,
    }


@dataclass
class ImportFeedback:
    """Details for the current import dialog, separate from saved project data."""

    skipped: Counter[str] = field(default_factory=Counter)
    target_hints: dict[tuple[str, str], str] = field(default_factory=dict)


def import_sql(
    text: str,
    default_database: str = DEFAULT_DATABASE,
    source: str = 'SQL',
    object_name: str | None = None,
    *,
    feedback: ImportFeedback | None = None,
    from_saved_project: bool = False,
) -> list[dict]:
    database = default_database.strip() or DEFAULT_DATABASE
    database_origin = (
        'the Default database field' if default_database.strip()
        else 'the Atlas fallback for a blank Default database field'
    )
    objects = []
    skipped = Counter()
    chunks = []
    for batch in batches(text):
        start = 0
        for token in sqlglot.tokenize(batch, read=DIALECT):
            if token.token_type.name == 'SEMICOLON':
                chunks.append(batch[start:token.start].strip())
                start = token.end + 1
        chunks.append(batch[start:].strip())
    for batch in chunks:
        # SSMS diagram properties can contain SQL-looking strings and GO tokens.
        clean = re.sub(r'\A(?:\s+|/\*[\s\S]*?\*/|--[^\n]*(?:\n|$))*', '', batch)
        if not clean:
            continue
        skip = re.match(r'^(SET|EXEC(?:UTE)?|GRANT|DENY)\b', clean, re.I)
        if skip:
            keyword = skip[1].upper()
            if not from_saved_project:
                check_statement_boundary(
                    sqlglot.tokenize(clean, read=DIALECT)[1:], source,
                    permission_list=keyword in ('GRANT', 'DENY'),
                )
            skipped[keyword] += 1
            continue
        if re.match(r'^CREATE\s+TABLE\b', clean, re.I):
            prepared = parse_table_sql(batch, None if from_saved_project else source)
        else:
            prepared = re.sub(r'^ALTER\s+VIEW\b', 'CREATE VIEW', clean, count=1, flags=re.I)
        try:
            statements = sqlglot.parse(prepared, read=DIALECT, error_level=ErrorLevel.RAISE)
        except Exception as error:
            raise ValueError(f'{source}: SQL parse error: {error}') from error
        for statement in statements:
            if statement is None: continue
            if not from_saved_project:
                if statement.find(exp.Into):
                    raise ValueError(
                        f'{source} contains SELECT INTO. Import a CREATE TABLE and '
                        'an INSERT INTO … SELECT with explicit target columns.'
                    )
                if any(len(table.parts) > 3 for table in statement.find_all(exp.Table)):
                    raise ValueError(
                        f'{source} uses a four-part linked-server name. Use a local '
                        'database.schema.object name in the definition and mapping.'
                    )
            if isinstance(statement, exp.Use):
                database = statement.this.name
                use_name = statement.this.sql(dialect=DIALECT)
                database_origin = f'USE {use_name} in this input'
                continue
            if isinstance(statement, exp.Create) and statement.kind in ('VIEW', 'TABLE'):
                target = statement.this
                explicit_columns = []
                if isinstance(target, exp.Schema):
                    explicit_columns = target.expressions
                    target = target.this
                name = qualified_name(target, database)
                kind = statement.kind.lower()
                cols = []
                if kind == 'table':
                    for col in explicit_columns:
                        if isinstance(col, exp.ColumnDef):
                            computed = next((c for c in col.find_all(exp.ComputedColumnConstraint)), None)
                            cols.append({'name': col.name, 'type': column_type(col), 'expression': computed.this.sql(dialect=DIALECT) if computed else None})
                    if not cols: raise ValueError(f'{name}: could not determine the CREATE TABLE columns.')
                query = statement.expression
                if kind == 'view' and not isinstance(query, exp.Query):
                    raise ValueError(f'{name}: the view definition has no supported SELECT query.')
                objects.append({'id': key(name), 'name': name, 'kind': kind, 'database': database,
                                'sql': batch, 'query': query.sql(dialect=DIALECT) if kind == 'view' else None,
                                'columns': cols, 'view_columns': [c.name for c in explicit_columns] if kind == 'view' else [], 'source': source})
            elif isinstance(statement, exp.Insert):
                insert = parse_insert(statement, batch, database, source)
                objects.append(insert)
                if feedback is not None:
                    table = statement.this.this
                    db_origin = (
                        'the INSERT target' if table.catalog else database_origin
                    )
                    schema_origin = (
                        'the INSERT target' if table.db else 'the Atlas default schema'
                    )
                    feedback.target_hints[database, batch] = (
                        f"In {source}, {table.sql(dialect=DIALECT)} resolves to "
                        f"{insert['name']}.\n"
                        f"Database {table.catalog or database} comes from {db_origin}. "
                        f"Schema {table.db or DEFAULT_SCHEMA} comes from "
                        f"{schema_origin}.\n"
                    )
            elif isinstance(statement, exp.Query):
                if not object_name:
                    raise ValueError(
                        f'{source}: enter an object name for a standalone SELECT '
                        'to import it as a view.'
                    )
                table = sqlglot.parse_one(object_name, read=DIALECT, into=exp.Table)
                if not from_saved_project and len(table.parts) > 3:
                    raise ValueError(
                        f'{source} needs an object name of up to three parts '
                        'for a standalone SELECT.'
                    )
                name = qualified_name(table, database)
                objects.append({'id': key(name), 'name': name, 'kind': 'view', 'database': database, 'sql': batch,
                                'query': statement.sql(dialect=DIALECT), 'columns': [], 'view_columns': [], 'source': source})
            else:
                label = statement.key.upper()
                if isinstance(statement, (exp.Create, exp.Alter, exp.Drop)):
                    label = f'{label} {statement.kind}'
                raise ValueError(
                    f'{source}: {label} is unsupported. Import CREATE TABLE, '
                    'CREATE/ALTER VIEW, INSERT INTO … SELECT, or a named SELECT.'
                )
    if not objects:
        details = ', '.join(f'{count} {kind}' for kind, count in skipped.items())
        skipped_note = f' Skipped {details}.' if details else ''
        raise ValueError(
            f'{source}: no definitions or INSERT mappings found.{skipped_note} '
            'Include a definition or mapping in each input.'
        )
    if feedback is not None:
        feedback.skipped.update(skipped)
    return objects


@dataclass(frozen=True)
class Ref:
    object: str
    column: str
    role: str = 'value'


class Analyzer:
    def __init__(self):
        self.cache: dict[str, dict] = {}

    def analyze(
        self,
        definitions: list[dict],
        root: str | None = None,
        inserts: Sequence[dict] = (),
        target_hints: dict[tuple[str, str], str] | None = None,
        *,
        insert_details: list[dict] | None = None,
    ) -> dict:
        objects = {o['id']: copy.deepcopy(o) for o in definitions}
        issues = []
        dependencies: dict[str, set[str]] = {}
        queries: dict[str, exp.Query] = {}

        def issue(obj, message, severity='warning', column=None):
            entry = {'object': obj, 'message': str(message), 'severity': severity}
            if column: entry['column'] = column
            if entry not in issues: issues.append(entry)

        for oid, obj in list(objects.items()):
            obj['dependencies'], obj['status'] = [], 'ready'
            if obj['kind'] != 'view': continue
            try:
                query, deps = self.prepare_query(
                    obj['query'], obj['database'], objects, obj.get('view_columns', [])
                )
                queries[oid], dependencies[oid] = query, deps
                obj['dependencies'] = sorted(deps)
            except Exception as error:
                obj['status'] = 'error'
                issue(oid, error, 'error')

        for oid, obj in objects.items():
            if obj['kind'] == 'missing': issue(oid, 'Source definition is missing.')

        # Dependencies first; no fabricated mappings through cycles.
        order, visited, active = [], set(), set()
        def visit(oid):
            if oid in active:
                issue(oid, 'A dependency cycle limits recursive lineage.', 'error')
                return
            if oid in visited: return
            active.add(oid)
            for dep in dependencies.get(oid, ()): visit(dep)
            active.remove(oid); visited.add(oid); order.append(oid)
        for oid in objects: visit(oid)

        schema = {}
        def add_schema(obj):
            parts = obj['name'].split('.')
            if len(parts) != 3 or not obj.get('columns'): return
            schema.setdefault(parts[0], {}).setdefault(parts[1], {})[parts[2]] = {c['name']: c.get('type') or 'UNKNOWN' for c in obj['columns']}
        for obj in objects.values(): add_schema(obj)

        edge_records = []
        for oid in order:
            obj = objects[oid]
            if oid not in queries: continue
            signature = digest({'owner': oid, 'query': obj['query'], 'view_columns': obj.get('view_columns'),
                                'sources': {d: [(c['name'],c.get('type')) for c in objects[d]['columns']] for d in sorted(dependencies[oid])}, 'database': obj['database']})
            cached = self.cache.get(signature)
            if cached:
                obj['columns'] = copy.deepcopy(cached['columns'])
                obj['status'] = cached['status']
                obj['row_dependencies'] = copy.deepcopy(cached['row_dependencies'])
                edge_records.extend(copy.deepcopy(cached['edges']))
                issues.extend(copy.deepcopy(cached['issues']))
                add_schema(obj)
                continue
            before = len(issues)
            local_edges = []
            try:
                columns, local_edges, rows = self.query_lineage(
                    queries[oid], oid, obj['database'], dependencies[oid],
                    objects, schema, issue,
                )
                obj['columns'], obj['row_dependencies'] = columns, rows
                obj['status'] = 'warning' if len(issues) > before else 'ready'
            except Exception as error:
                incomplete = any(objects[d]['kind']=='missing' or objects[d].get('status')=='incomplete' for d in dependencies.get(oid,()))
                obj['status'] = 'incomplete' if incomplete else 'error'
                local_edges = []
                # Do not retain a plausible-looking partial result on parser failure.
                obj['columns'] = []
                issue(oid, f'{"Import the source definitions and schemas" if incomplete else "Could not build lineage"}: {error}', 'warning' if incomplete else 'error')
            edge_records.extend(local_edges)
            add_schema(obj)
            self.cache[signature] = {'columns': copy.deepcopy(obj['columns']), 'status': obj['status'],
                                     'row_dependencies': copy.deepcopy(obj.get('row_dependencies', [])),
                                     'edges': copy.deepcopy(local_edges), 'issues': copy.deepcopy(issues[before:])}

        # inserts consume resolved schemas without changing the declared table columns
        for insert in inserts:
            hint = ''
            if target_hints:
                hint = target_hints.get((insert['database'], insert['sql']), '')
            detail = {} if insert_details is not None else None
            edges = self.insert_lineage(insert, objects, schema, issue, hint, detail)
            edge_records.extend(edges)
            if insert_details is not None:
                insert_details.append(detail)

        object_edges = []
        for oid, obj in objects.items():
            for dep in obj.get('dependencies', []):
                object_edges.append({'source': dep, 'target': oid})
        used = {e['source'] for e in object_edges}
        roots = [oid for oid,o in objects.items() if o['kind'] == 'view' and oid not in used]
        roots.extend(
            oid for oid, obj in objects.items()
            if obj.get('insert_target') and oid not in used
        )
        root = key(root) if root and key(root) in objects else (roots[0] if roots else next(iter(objects), None))
        unique_edges = {digest(e): dict(e, id=digest(e)) for e in edge_records}
        for obj in objects.values():
            obj.pop('query', None)
            obj.pop('view_columns', None)
            obj['column_count'] = len(obj.get('columns', []))
        return {'objects': list(objects.values()), 'object_edges': object_edges, 'column_edges': list(unique_edges.values()),
                'issues': issues, 'root': root, 'roots': roots, 'parser': f'SQLGlot {sqlglot.__version__} / T-SQL'}

    @staticmethod
    def prepare_query(
        sql: str, database: str, objects: dict, view_columns: list[str] | None = None
    ) -> tuple[exp.Query, set[str]]:
        query = sqlglot.parse_one(sql, read=DIALECT)
        if view_columns:
            for projection, alias in zip(query.selects, view_columns):
                projection.replace(exp.alias_(projection.unalias(), alias, quoted=True))
        scope = build_scope(query)
        if scope is None:
            raise ValueError('Could not determine the query scope.')

        deps = set()
        # physical sources exclude ctes and subqueries
        for nested in scope.traverse():
            for source in nested.sources.values():
                if not isinstance(source, exp.Table):
                    continue
                full = qualified_name(source, database)
                source_id = key(full)
                deps.add(source_id)
                if source_id not in objects:
                    objects[source_id] = {
                        'id': source_id, 'name': full, 'kind': 'missing',
                        'database': full.split('.')[0], 'columns': [], 'sql': '',
                        'dependencies': [], 'status': 'missing',
                    }
                parts = full.split('.')
                source.set('catalog', exp.to_identifier(parts[-3], quoted=True))
                source.set('db', exp.to_identifier(parts[-2], quoted=True))
        return query, deps

    def query_lineage(
        self, query, owner, database, deps, objects, schema, issue, target_columns=None
    ):
        qualified = qualify(
            query.copy(), dialect=DIALECT, db=DEFAULT_SCHEMA, catalog=database,
            schema=schema,
            validate_qualify_columns=True, identify=False, quote_identifiers=False,
        )
        scope = build_scope(qualified)
        if scope is None:
            raise ValueError('Could not analyze the SELECT structure.')
        self.validate_unions(scope)
        projections = qualified.selects
        if any(not p.alias_or_name or p.is_star for p in projections):
            raise ValueError('Could not expand SELECT *. Import the source schema.')
        if target_columns is not None:
            validate_insert_count(
                objects[owner]['name'], len(target_columns), len(projections)
            )

        original_names = [p.alias_or_name for p in query.selects]
        display_names = {
            key(col['name']): col['name']
            for dep in deps
            for col in objects[dep]['columns']
        }
        columns, edges = [], []
        for index, projection in enumerate(projections):
            name = projection.alias_or_name
            if target_columns is not None:
                name = target_columns[index]
            elif (
                len(original_names) == len(projections) and original_names[index] != '*'
            ):
                name = original_names[index]
            else:
                name = display_names.get(key(name), name)
            refs, expressions, terminals = self.resolve(
                scope, index, objects, issue, owner
            )
            columns.append({
                'name': name, 'type': 'UNKNOWN', 'expressions': expressions,
                'terminals': terminals,
            })
            for ref in sorted(refs, key=lambda ref: (ref.object, ref.column, ref.role)):
                edges.append({
                    'source': ref.object, 'source_column': ref.column, 'target': owner,
                    'target_column': name, 'role': ref.role,
                })

        # row filters are distinct from value dependencies
        row_refs = set()
        for nested in scope.traverse():
            expr = nested.expression
            conditions = [
                expr.args.get(k)
                for k in ('where', 'having', 'qualify', 'group', 'order')
            ]
            conditions += [join.args.get('on') for join in expr.args.get('joins', [])]
            for condition in filter(None, conditions):
                for col in find_all_in_scope(condition, exp.Column):
                    row_refs.update(
                        self.resolve_column(
                            nested, col, objects, issue, owner, 'row', set()
                        )
                    )
        rows = [
            {'object': ref.object, 'column': ref.column}
            for ref in sorted(row_refs, key=lambda ref: (ref.object, ref.column))
        ]
        return columns, edges, rows

    def insert_lineage(
        self, insert: dict, objects: dict, schema: dict, issue, target_hint: str = '',
        detail: dict | None = None,
    ) -> list[dict]:
        owner = insert['id']
        target_name = insert['name']
        target = objects.get(owner)
        if not target or target['kind'] != 'table':
            reason = (
                f'{target_name} is a view. ' if target and target['kind'] == 'view'
                else ''
            )
            issue(
                owner,
                f'{target_hint}{reason}Import the CREATE TABLE for {target_name} '
                'with the listed columns, here or beforehand. To choose another '
                'database or schema, qualify the name in both statements.',
                'error',
            )
            return []

        declared = {key(col['name']): col for col in target['columns']}
        target_columns = []
        for name in insert['target_columns']:
            column = declared.get(key(name))
            if column is None:
                issue(
                    owner, f'INSERT target column {target_name}.[{name}] is unknown.',
                    'error',
                )
                return []
            target_columns.append(column['name'])

        target['insert_target'] = True
        deps = set()
        database = insert['database']
        try:
            query, deps = self.prepare_query(insert['query'], database, objects)
            if detail is not None:
                detail['sources'] = deps
            target['dependencies'] = sorted(set(target['dependencies']) | deps)
            for dep in sorted(deps):
                if objects[dep]['kind'] == 'missing':
                    issue(dep, 'Source definition is missing.')
            projected, edges, rows = self.query_lineage(
                query, owner, database, deps, objects, schema, issue, target_columns
            )
        except Exception as error:
            incomplete = not isinstance(error, InsertColumnCountError) and any(
                objects[dep]['status'] in ('missing', 'incomplete') for dep in deps
            )
            severity = 'warning' if incomplete else 'error'
            target['status'] = 'incomplete' if incomplete else 'error'
            issue(
                owner, f'Could not build INSERT lineage for {target_name}: {error}',
                severity,
            )
            return []

        for projected_col in projected:
            column = declared[key(projected_col['name'])]
            for field in ('expressions', 'terminals'):
                column[field] = self.dedup(column.get(field, []) + projected_col[field])
        target['row_dependencies'] = self.dedup(
            target.get('row_dependencies', []) + rows
        )
        if detail is not None:
            detail['rows'] = rows
            detail['edges'] = edges
        return edges

    def validate_unions(self, scope):
        for s in scope.traverse():
            if s.set_operation_scopes:
                counts = {len(branch.expression.selects) for branch in s.set_operation_scopes}
                if len(counts) > 1: raise ValueError(f'UNION branches have different column counts: {sorted(counts)}.')

    def resolve(self, scope, index, objects, issue, owner, role='value', seen=None):
        scope = self.unwrap_scope(scope)
        seen = set() if seen is None else seen
        marker = (id(scope), index, role)
        if marker in seen:
            issue(owner, 'A recursive CTE reference limits lineage.')
            return set(), [], []
        seen = seen | {marker}
        if scope.set_operation_scopes:
            refs, exprs, terms = set(), [], []
            for branch_no, branch in enumerate(scope.set_operation_scopes, 1):
                rr, ee, tt = self.resolve(branch, index, objects, issue, owner, role, seen)
                refs |= rr
                exprs.extend(dict(e, branch=f'{branch_no}' + ('.'+e['branch'] if e.get('branch') else '')) for e in ee)
                terms.extend(dict(t, branch=f'{branch_no}' + ('.'+t['branch'] if t.get('branch') else '')) for t in tt)
            return refs, self.dedup(exprs), self.dedup(terms)
        selects = scope.expression.selects
        if index >= len(selects):
            raise ValueError('Column position is out of range for the UNION branch.')
        projection = selects[index]
        value = projection.unalias()
        cols = list(find_all_in_scope(value, exp.Column))
        refs = set()
        scalar_scopes = [s for s in scope.subquery_scopes if any(e is s.expression for e in value.walk())]
        scalar_exprs, scalar_terms = [], []
        for sub in scalar_scopes:
            rr, ee, tt = self.resolve(sub, 0, objects, issue, owner, role, seen)
            refs |= rr; scalar_exprs.extend(ee); scalar_terms.extend(tt)
        for col in cols:
            col_role = role
            if role == 'value':
                parent = col.parent
                while parent and parent is not projection:
                    if isinstance(parent, (exp.If, exp.Case)) and parent.this and any(c is col for c in parent.this.walk()): col_role = 'condition'; break
                    if isinstance(parent, exp.Window):
                        if any(any(v is col for v in c.walk()) for c in parent.args.get('partition_by', [])) or (parent.args.get('order') and any(c is col for c in parent.args['order'].walk())):
                            col_role = 'condition'
                    parent = parent.parent
            refs |= self.resolve_column(scope, col, objects, issue, owner, col_role, seen)
        expression_type = 'Direct' if isinstance(value, exp.Column) else 'Calculation'
        constants = list(scalar_terms)
        row_aggregate = any(isinstance(c.this, exp.Star) for c in value.find_all(exp.Count))
        if row_aggregate:
            expression_type = 'Row aggregate'
            for source in scope.selected_sources.values():
                if isinstance(source[1], exp.Table):
                    refs.add(Ref(key(qualified_name(source[1], objects[owner]['database'])), '*', 'row'))
        if not cols and not scalar_scopes and not row_aggregate:
            expression_type = 'NULL' if isinstance(value, exp.Null) or (isinstance(value, (exp.Cast, exp.TryCast)) and isinstance(value.this, exp.Null)) else 'Constant'
            constants = [{'type': expression_type, 'expression': value.sql(dialect=DIALECT)}]
        exprs = [{'expression': value.sql(dialect=DIALECT), 'type': expression_type}] + scalar_exprs
        # Keep inner CTE / subquery expressions alongside the outer projection.
        for col in cols:
            found = self.find_source(scope, col.table)
            if found and isinstance(found[1], Scope):
                sub = self.unwrap_scope(found[1])
                indexes = [i for i,p in enumerate(sub.expression.selects) if key(p.alias_or_name) == key(col.name)]
                if indexes:
                    _, ee, tt = self.resolve(sub, indexes[0], objects, issue, owner, role, seen)
                    exprs.extend(ee); constants.extend(tt)
        return refs, self.dedup(exprs), self.dedup(constants)

    @staticmethod
    def unwrap_scope(scope):
        if isinstance(scope.expression, exp.Lateral) and scope.subquery_scopes:
            return scope.subquery_scopes[0]
        return scope

    @staticmethod
    def dedup(records):
        return list({digest(record):record for record in records}.values())

    @staticmethod
    def find_source(scope, alias):
        while scope:
            for name, source in scope.sources.items():
                if key(name) == key(alias): return scope, source
            scope = scope.parent
        return None

    def resolve_column(self, scope, column, objects, issue, owner, role, seen):
        scope = self.unwrap_scope(scope)
        if not column.table:
            matches = [i for i,p in enumerate(scope.expression.selects) if key(p.alias_or_name) == key(column.name) and p.unalias() is not column and (not isinstance(p.unalias(),exp.Column) or p.unalias().table)]
            if matches:
                refs, _, _ = self.resolve(scope, matches[0], objects, issue, owner, role, seen)
                return refs
        found = self.find_source(scope, column.table)
        if not found:
            issue(owner, f'Could not resolve the source of column {column.sql(dialect=DIALECT)}.', column=column.name)
            return set()
        _, source = found
        if isinstance(source, exp.Table):
            name = qualified_name(source, objects[owner]['database'])
            oid = key(name)
            obj = objects.get(oid)
            actual = next((c['name'] for c in obj.get('columns', []) if key(c['name']) == key(column.name)), None) if obj else None
            if actual is None:
                issue(owner, f'Column {name}.[{column.name}] is absent from the source schema.', column=column.name)
            return {Ref(oid, actual or column.name, role)}
        if isinstance(source, Scope):
            source = self.unwrap_scope(source)
            indexes = [i for i,p in enumerate(source.expression.selects) if key(p.alias_or_name) == key(column.name)]
            if not indexes:
                issue(owner, f'Column {column.name} was not found in the CTE or subquery.', column=column.name)
                return set()
            refs, _, _ = self.resolve(source, indexes[0], objects, issue, owner, role, seen)
            return refs
        issue(owner, f'Source {column.table} requires separate analysis.', column=column.name)
        return set()


def new_project(definitions: list[dict], name='New project') -> dict:
    return {'format_version': FORMAT_VERSION, 'id': digest([name, [o['name'] for o in definitions]]),
            'name': name, 'definitions': definitions, 'root': definitions[0]['id'] if definitions else None, 'view': {}}
