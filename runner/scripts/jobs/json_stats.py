"""json_stats: describe the structure of a JSON value (type counts, depth, keys)."""

MAX_DEPTH = 64
MAX_ITEMS = 5000


def _type_name(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return "unknown"


def run(args):
    value = args.get("data")
    counts = {"object": 0, "array": 0, "string": 0, "number": 0, "boolean": 0, "null": 0}
    nodes = 0
    keys = 0
    max_depth = 0
    text_bytes = 0
    total_items = 0
    stack = [(value, 0)]
    while stack:
        current, depth = stack.pop()
        nodes += 1
        if depth > max_depth:
            max_depth = depth
        kind = _type_name(current)
        counts[kind] += 1
        if kind == "object":
            if depth >= MAX_DEPTH:
                raise ValueError(f"data is nested deeper than {MAX_DEPTH} levels")
            keys += len(current)
            total_items += len(current)
            if total_items > MAX_ITEMS:
                raise ValueError(f"data has more than {MAX_ITEMS} items")
            for key, child in current.items():
                text_bytes += len(key.encode("utf-8"))
                stack.append((child, depth + 1))
        elif kind == "array":
            if depth >= MAX_DEPTH:
                raise ValueError(f"data is nested deeper than {MAX_DEPTH} levels")
            total_items += len(current)
            if total_items > MAX_ITEMS:
                raise ValueError(f"data has more than {MAX_ITEMS} items")
            for child in current:
                stack.append((child, depth + 1))
        elif kind == "string":
            text_bytes += len(current.encode("utf-8"))
    return {
        "type": _type_name(value),
        "nodes": nodes,
        "keys": keys,
        "maxDepth": max_depth,
        "textBytes": text_bytes,
        "types": counts,
    }
