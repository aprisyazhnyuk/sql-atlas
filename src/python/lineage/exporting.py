import json
from pathlib import Path


def standalone_html(base: Path, payload: dict) -> str:
    html = (base / 'web/index.html').read_text(encoding='utf-8')
    css = (base / 'web/style.css').read_text(encoding='utf-8')
    js = (base / 'web/app.js').read_text(encoding='utf-8')
    data = json.dumps(payload, ensure_ascii=False).replace('<', '\\u003c').replace('\u2028','\\u2028').replace('\u2029','\\u2029')
    return html.replace('<link rel="stylesheet" href="/style.css">', '<style>'+css+'</style>').replace(
        '<script src="/app.js" defer></script>', '<script>window.LINEAGE_BOOT='+data+';window.LINEAGE_READONLY=true;</script><script>'+js.replace('</script', '<\\/script')+'</script>')
