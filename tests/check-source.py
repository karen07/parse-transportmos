"""Check source text and Python/JSON syntax without generating bytecode."""

import ast
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
for folder in ("transport_map", "web", "tests"):
    for path in sorted((root / folder).rglob("*")):
        if not path.is_file() or any(
            part.startswith(".") for part in path.relative_to(root).parts
        ):
            continue
        if path.suffix in (".py", ".js", ".mjs", ".cjs"):
            text = path.read_text(encoding="ascii")
            if path.suffix == ".py":
                ast.parse(text, filename=str(path))
                if any(len(line) > 100 for line in text.splitlines()):
                    raise ValueError(f"Python line exceeds 100 characters: {path}")
        elif path.suffix == ".json":
            json.loads(path.read_text(encoding="utf-8"))
print("PASS: source ASCII, Python/JSON syntax and Python line lengths")
