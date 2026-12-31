"""regex_extract: bounded regular-expression matches from a short text."""
import re

MAX_TEXT_CHARS = 12000
MAX_PATTERN_CHARS = 200
FLAG_BITS = {"i": re.IGNORECASE, "m": re.MULTILINE, "s": re.DOTALL}


def run(args):
    text = args["text"]
    pattern = args["pattern"]
    flags_text = args.get("flags", "") or ""
    max_matches = args.get("maxMatches", 20)
    group = args.get("group", 0)

    if len(text) > MAX_TEXT_CHARS:
        raise ValueError(f"text is longer than {MAX_TEXT_CHARS} characters")
    if len(pattern) > MAX_PATTERN_CHARS:
        raise ValueError(f"pattern is longer than {MAX_PATTERN_CHARS} characters")
    if not isinstance(flags_text, str) or len(set(flags_text)) != len(flags_text) or any(ch not in FLAG_BITS for ch in flags_text):
        raise ValueError("flags can only contain i, m and s (each at most once)")
    if not isinstance(max_matches, int) or isinstance(max_matches, bool) or not (1 <= max_matches <= 50):
        raise ValueError("maxMatches must be a whole number from 1 to 50")
    if not isinstance(group, int) or isinstance(group, bool) or not (0 <= group <= 9):
        raise ValueError("group must be a whole number from 0 to 9")

    flags = 0
    for ch in flags_text:
        flags |= FLAG_BITS[ch]
    try:
        regex = re.compile(pattern, flags)
    except re.error as exc:
        raise ValueError(f"Invalid regular expression: {str(exc)[:160]}")
    if group > regex.groups:
        raise ValueError(f"group {group} does not exist in this pattern (it has {regex.groups} capturing group(s))")

    matches = []
    truncated = False
    for match in regex.finditer(text):
        if len(matches) >= max_matches:
            truncated = True
            break
        value = match.group(group)
        if value is not None and len(value) > 500:
            value = value[:500]
            truncated = True
        matches.append(value)

    return {"shown": len(matches), "truncated": truncated, "matches": matches}
