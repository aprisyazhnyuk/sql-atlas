"""Bundle the local SQL Atlas sources as one offline HTML editor."""

import argparse
import base64
import json
import tempfile
from html import escape
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "src" / "web"
PYTHON = ROOT / "src" / "python"
VENDOR = ROOT / "vendor"
RUNTIME_ASSETS = {
    "atlas-runtime-loader": "pyodide.js",
    "atlas-runtime-module": "pyodide.asm.js",
    "atlas-runtime-wasm": "pyodide.asm.wasm",
    "atlas-runtime-stdlib": "python_stdlib.zip",
    "atlas-runtime-lock": "pyodide-lock.json",
}


def python_bundle() -> bytes:
    bundle = BytesIO((VENDOR / "sqlglot-30.25.0.zip").read_bytes())
    with ZipFile(bundle, "a") as archive:
        for source in sorted((PYTHON / "lineage").glob("*.py")):
            # fixed metadata makes the bundle independent of file timestamps
            entry = ZipInfo(source.relative_to(PYTHON).as_posix())
            archive.writestr(entry, source.read_bytes())
    return bundle.getvalue()


def binary_script(script_id: str, data: bytes) -> str:
    encoded = base64.b64encode(data).decode("ascii")
    return (
        f'<script type="application/octet-stream" id="{script_id}">{encoded}</script>'
    )


def build_html() -> str:
    project = json.loads((WEB / "empty-project.json").read_text(encoding="utf-8"))
    project_json = json.dumps(project, ensure_ascii=False, separators=(",", ":"))
    project_json = project_json.replace("<", "\\u003c")
    payloads = [
        '<script type="application/json" id="atlas-offline-project">'
        f"{project_json}</script>",
        *(
            binary_script(script_id, (VENDOR / "pyodide" / filename).read_bytes())
            for script_id, filename in RUNTIME_ASSETS.items()
        ),
        binary_script("atlas-python", python_bundle()),
        binary_script("atlas-worker", (WEB / "worker.js").read_bytes()),
    ]
    styles = (WEB / "style.css").read_text(encoding="utf-8")
    offline = (WEB / "offline.js").read_text(encoding="utf-8")
    object_editor = (WEB / "object-editor.js").read_text(encoding="utf-8")
    draft_links = (WEB / "draft-links.js").read_text(encoding="utf-8")
    app = (WEB / "app.js").read_text(encoding="utf-8")
    html = (WEB / "index.html").read_text(encoding="utf-8")
    for name, content in {
        "STYLES": f"<style>\n{styles}</style>",
        "LICENSE": escape((ROOT / "LICENSE").read_text(encoding="utf-8"), quote=False),
        "NOTICES": (VENDOR / "THIRD_PARTY_NOTICES.txt").read_text(
            encoding="utf-8"
        ),
        "PAYLOADS": "\n".join(payloads),
        "OFFLINE": f"<script>\n{offline}</script>",
        "OBJECT_EDITOR": f"<script>\n{object_editor}</script>",
        "DRAFT_LINKS": f"<script>\n{draft_links}</script>",
        "APP": f"<script>\n{app}</script>",
    }.items():
        marker = f"<!-- ATLAS_{name} -->"
        if html.count(marker) != 1:
            raise ValueError(f"Expected one {marker} in {WEB / 'index.html'}")
        html = html.replace(marker, content, 1)
    return html


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "output", type=Path, nargs="?", default=ROOT / "outputs" / "SQL_Atlas.html"
    )
    output = parser.parse_args().output
    html = build_html()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", newline="\n", dir=output.parent, delete=False
    ) as temporary:
        temporary_path = Path(temporary.name)
        try:
            temporary.write(html)
            temporary.close()
            temporary_path.replace(output)
        finally:
            temporary_path.unlink(missing_ok=True)
    print(f"Built {output}")


if __name__ == "__main__":
    main()
