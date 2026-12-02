"""Store planned column connections separately from analyzed SQL lineage."""

from .engine import key


_ENDPOINTS = ('source', 'source_column', 'target', 'target_column')


def _field(link: dict, name: str) -> str:
    value = link.get(name)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"A draft link needs a nonempty {name.replace('_', ' ')}.")
    return value


def validated_draft_links(links: list) -> list[dict]:
    if not isinstance(links, list):
        raise ValueError('The project draft links must be a list.')
    result = []
    ids, directions = set(), set()
    for link in links:
        if not isinstance(link, dict):
            raise ValueError('The project contains an invalid draft link.')
        record = {name: _field(link, name) for name in ('id', *_ENDPOINTS)}
        direction = tuple(key(record[name]) for name in _ENDPOINTS)
        if direction[:2] == direction[2:]:
            raise ValueError('Choose two different columns for a draft link.')
        if record['id'] in ids:
            raise ValueError('Two draft links have the same ID.')
        if direction in directions:
            raise ValueError(
                'A draft link already connects these columns in this direction.'
            )
        ids.add(record['id'])
        directions.add(direction)
        record['source'], record['target'] = direction[0], direction[2]
        result.append(record)
    return result


def resolve_draft_endpoints(selection: dict, model: dict) -> dict:
    if not isinstance(selection, dict):
        raise ValueError('Choose source and target columns for the draft link.')
    objects = {
        obj['id']: obj for obj in model['objects'] if obj['kind'] in ('table', 'view')
    }
    result = {}
    for side in ('source', 'target'):
        obj = objects.get(key(_field(selection, side)))
        if obj is None:
            raise ValueError(f'Choose a defined table or view for the {side}.')
        field = f'{side}_column'
        selected_column = key(_field(selection, field))
        column = next(
            (c['name'] for c in obj['columns'] if key(c['name']) == selected_column),
            None,
        )
        if column is None:
            raise ValueError(f"Choose a {side} column from {obj['name']}.")
        result[side], result[field] = obj['id'], column
    return result


def current_draft_columns(links: list[dict], model: dict) -> list[dict]:
    # keep missing names for repair and use the analyzer's spelling for resolved ones
    names = {
        (obj['id'], key(column['name'])): column['name']
        for obj in model['objects']
        if obj['kind'] != 'missing'
        for column in obj['columns']
    }
    resolved = []
    for link in links:
        record = link.copy()
        for side in ('source', 'target'):
            field = f'{side}_column'
            record[field] = names.get((link[side], key(link[field])), link[field])
        resolved.append(record)
    return resolved


def draft_link_index(links: list[dict], link_id: str) -> int:
    for index, link in enumerate(links):
        if link['id'] == link_id:
            return index
    raise ValueError('This draft link no longer exists.')
