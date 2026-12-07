#!/usr/bin/env python3
"""Fail-closed Python mutation helper for dynamic proof.

A sentinel is selected from the declared return annotation. An unannotated function
may use a direct, unambiguous observed test oracle supplied by the spike, or,
when its own body never returns a value, `None`: it already returns None on every
path, so the mutation removes only its side effects and cannot change the type a
caller receives.

For every other return type (a class, a model, a protocol, or no annotation on a
function that returns a value) there is no ready-made value of that type. The body
then returns a placeholder object defined inside the mutated function: it equals
nothing but another placeholder, is false and empty, and answers any ordinary
attribute, call or index with itself. A test that compares anything about the result
with an expected value fails at its own assert; a test that never looks at the result,
or that compares it only with another call of the same function, survives. Generators and
unsupported shapes are still refused.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
from pathlib import Path


def fail(reason: str) -> None:
    print(json.dumps({"ok": False, "reason": reason}))
    raise SystemExit(0)


def leading_ws(line: str) -> str:
    return line[: len(line) - len(line.lstrip(" \t"))]


def annotation_name(annotation: ast.expr | None) -> str | None:
    if annotation is None:
        return None
    try:
        return ast.unparse(annotation).replace(" ", "")
    except Exception:
        return None


def sentinel_for(annotation: ast.expr | None, oracle_type: str | None) -> tuple[str, str] | None:
    """Return (expression, provenance), never infer an unsupported return type."""
    name = annotation_name(annotation)
    if name:
        lowered = name.lower().replace("typing.", "").replace("collections.abc.", "")
        if lowered == "bool":
            return "False", "annotation:bool"
        if lowered in {"str", "builtins.str"}:
            return "''", "annotation:str"
        if lowered in {"none", "nonetype"} or lowered.startswith(("optional[", "union[none,")) or ",none]" in lowered or "|none" in lowered:
            return "None", "annotation:optional"
        if lowered in {"int", "float", "complex", "decimal", "fraction", "number", "numbers.number"} or lowered.startswith(("int[", "float[")):
            return "0", "annotation:scalar"
        if lowered.startswith(("dict[", "mapping[")) or lowered in {"dict", "mapping"}:
            return "{}", "annotation:mapping"
        if lowered.startswith(("list[", "set[", "tuple[", "sequence[", "iterable[", "collection[", "frozenset[", "deque[")) or lowered in {"list", "set", "tuple", "sequence", "iterable", "collection"}:
            # [] is intentionally type-compatible enough for abstract collection return types;
            # the proof oracle still requires an assertion kill, never this heuristic alone.
            return "[]", "annotation:collection"
        return None
    observed = {
        "bool": "False",
        "str": "''",
        "collection": "[]",
        "optional": "None",
        "scalar": "0",
    }.get(oracle_type or "")
    return (observed, f"observed_oracle:{oracle_type}") if observed else None


PLACEHOLDER_NAME = "_OrangeProReplacedValue"
PLACEHOLDER_SOURCE = "placeholder:any_return_type"
# Every placeholder's class carries this mark. Two placeholders are equal to each other (the class is made
# anew on each call, so `isinstance` cannot say it): a test that compares the function's output with another
# call of the same function then passes on the fault, exactly as it would on any consistent wrong value.
PLACEHOLDER_MARK = "_orangepro_replaced_value"


def placeholder_class(indent: str) -> list[str]:
    """The placeholder's class, one statement per line at `indent`.

    It must never hang and must fail plainly where it cannot stand in: it equals only another
    placeholder (as two results of the same wrong function would be equal), iterating it gives nothing,
    its length is 0, it is false, it has a fixed hash, it is not awaitable, and a name with two leading
    underscores is not answered (so a serializer or validator that inspects it does not recurse).
    """
    body = indent + "    "
    return [
        f"{indent}class {PLACEHOLDER_NAME}:\n",
        f"{body}__slots__ = ()\n",
        f"{body}{PLACEHOLDER_MARK} = True\n",
        f"{body}def __getattr__(self, name):\n",
        f'{body}    if name.startswith("__"):\n',
        f"{body}        raise AttributeError(name)\n",
        f"{body}    return self\n",
        f"{body}def __call__(self, *args, **kwargs):\n",
        f"{body}    return self\n",
        f"{body}def __getitem__(self, key):\n",
        f"{body}    return self\n",
        f"{body}def __iter__(self):\n",
        f"{body}    return iter(())\n",
        f"{body}def __len__(self):\n",
        f"{body}    return 0\n",
        f"{body}def __bool__(self):\n",
        f"{body}    return False\n",
        f"{body}def __eq__(self, other):\n",
        f'{body}    return getattr(type(other), "{PLACEHOLDER_MARK}", False) is True\n',
        f"{body}def __ne__(self, other):\n",
        f"{body}    return not self.__eq__(other)\n",
        f"{body}def __hash__(self):\n",
        f"{body}    return 0\n",
        f"{body}def __repr__(self):\n",
        f'{body}    return "<value replaced by OrangePro>"\n',
    ]


def functions_named(tree: ast.AST, name: str, class_name: str | None) -> list[ast.FunctionDef | ast.AsyncFunctionDef]:
    """Every function with this name; with `class_name`, only those written directly inside a class of that name."""
    found: list[ast.FunctionDef | ast.AsyncFunctionDef] = []
    stack: list[tuple[ast.AST, ast.AST | None]] = [(tree, None)]
    while stack:
        node, parent = stack.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            if class_name is None or (isinstance(parent, ast.ClassDef) and parent.name == class_name):
                found.append(node)
        stack.extend((child, node) for child in ast.iter_child_nodes(node))
    return found


def returns_value(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    """True when the function's own body (not nested functions or classes) returns a value."""
    stack: list[ast.AST] = list(fn.body)
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(node, ast.Return) and node.value is not None and not (isinstance(node.value, ast.Constant) and node.value.value is None):
            return True
        stack.extend(ast.iter_child_nodes(node))
    return False


# The mutated body first records that it ran, then returns the sentinel. It appends one line to the
# file named by this environment variable, which the proof script sets for the mutated run alone.
# `io.open` is used so a test that patches `builtins.open` does not hide it. It never raises: a
# failure leaves the file as it was, which the proof script reads as "reach unknown".
REACH_ENV = "ORANGEPRO_REACH_FILE"


def reach_marker(indent: str) -> list[str]:
    return [
        f"{indent}try:\n",
        f'{indent}    __import__("io").open(__import__("os").environ["{REACH_ENV}"], "a").write("ran\\n")\n',
        f"{indent}except BaseException:\n",
        f"{indent}    pass\n",
    ]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", required=True)
    parser.add_argument("--func", required=True)
    parser.add_argument("--mode", choices=["sentinel", "equivalent"], default="sentinel")
    parser.add_argument("--oracle-type", choices=["bool", "str", "collection", "optional", "scalar"])
    # The class the symbol names (`Class.method`). Read only when the bare name occurs more than once.
    parser.add_argument("--class-name")
    args = parser.parse_args()

    if args.mode == "equivalent":
        print(json.dumps({"ok": True, "changed": False, "sentinel": None, "sentinel_source": "equivalent"}))
        return

    target = Path(args.file)
    text = target.read_text(encoding="utf8")
    lines = text.splitlines(keepends=True)
    try:
        tree = ast.parse(text, filename=str(target))
    except SyntaxError as exc:
        fail(f"syntax_error:{exc.lineno}")

    candidates = functions_named(tree, args.func, None)
    if len(candidates) > 1 and args.class_name:
        # Two functions share the name: the symbol's own class says which one is meant.
        candidates = functions_named(tree, args.func, args.class_name)
    if len(candidates) != 1:
        fail("ambiguous_function" if candidates else "function_not_found")
    fn = candidates[0]
    if fn.end_lineno is None or not fn.body:
        fail("unsupported_function_shape")
    if any(isinstance(node, (ast.Yield, ast.YieldFrom)) for node in ast.walk(fn)):
        fail("unsupported_generator")

    sentinel = sentinel_for(fn.returns, args.oracle_type)
    if sentinel is None and fn.returns is None and not returns_value(fn):
        sentinel = ("None", "body:no_return_value")
    placeholder = sentinel is None
    if placeholder:
        sentinel = (f"{PLACEHOLDER_NAME}()", PLACEHOLDER_SOURCE)
    expression, sentinel_source = sentinel

    first_body = fn.body[0]
    start = first_body.lineno
    end = fn.end_lineno
    if start < 1 or end < start or end > len(lines):
        fail("unsupported_function_range")

    replacement: str
    if start == fn.lineno and end == fn.lineno:
        header_line = lines[fn.lineno - 1]
        match = re.match(r"^(\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\([^)]*\)(?:\s*->\s*[^:]+)?):\s*.+$", header_line)
        if not match:
            fail("unsupported_inline_suite")
        body_indent = leading_ws(header_line) + "    "
        lines[start - 1 : end] = [f"{match.group(1)}:\n", *reach_marker(body_indent), *(placeholder_class(body_indent) if placeholder else []), f"{body_indent}return {expression}\n"]
    else:
        indent = leading_ws(lines[start - 1])
        header_indent = leading_ws(lines[fn.lineno - 1])
        if not indent or len(indent.replace("\t", "    ")) <= len(header_indent.replace("\t", "    ")):
            fail("unsupported_suite_indent")
        replacement = f"{indent}return {expression}\n"
        lines[start - 1 : end] = [*reach_marker(indent), *(placeholder_class(indent) if placeholder else []), replacement]

    target.write_text("".join(lines), encoding="utf8")
    print(json.dumps({
        "ok": True,
        "changed": True,
        "start_line": start,
        "end_line": end,
        "sentinel": expression,
        "sentinel_source": sentinel_source,
    }))


if __name__ == "__main__":
    main()
