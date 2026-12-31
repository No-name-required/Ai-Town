"""csv_summary: parse a small CSV and report row/column stats."""
import csv
import io

MAX_CHARS = 12000
MAX_ROWS = 2000
MAX_COLUMNS = 20
MAX_VALUE_CHARS = 60


def run(args):
    text = args["csv"]
    delimiter = args.get("delimiter", ",")
    has_header = args.get("has_header", True)
    if len(text) > MAX_CHARS:
        raise ValueError(f"csv is longer than {MAX_CHARS} characters")
    if delimiter not in (",", ";", "\t", "|"):
        raise ValueError("delimiter must be one of , ; tab |")
    if not isinstance(has_header, bool):
        raise ValueError("has_header must be true or false")

    rows = []
    try:
        reader = csv.reader(io.StringIO(text), delimiter=delimiter)
        for row in reader:
            if len(rows) >= MAX_ROWS + 1:
                raise ValueError(f"CSV has more than {MAX_ROWS} rows")
            rows.append(row)
    except csv.Error as exc:
        raise ValueError(f"Could not parse CSV: {str(exc)[:120]}")

    if not rows:
        raise ValueError("CSV is empty")
    width = max(len(row) for row in rows)
    if width == 0:
        raise ValueError("CSV has no columns")

    headers = [f"column_{i + 1}" for i in range(width)]
    data_rows = rows
    if has_header:
        header_row = rows[0]
        for i in range(width):
            label = header_row[i].strip()[:MAX_VALUE_CHARS] if i < len(header_row) else ""
            headers[i] = label or f"column_{i + 1}"
        data_rows = rows[1:]

    columns = []
    for ci in range(min(width, MAX_COLUMNS)):
        filled = []
        empty = 0
        for row in data_rows:
            cell = row[ci].strip() if ci < len(row) else ""
            if cell == "":
                empty += 1
            else:
                filled.append(cell)
        numbers = []
        for cell in filled:
            try:
                numbers.append(float(cell))
            except ValueError:
                pass
        column = {"name": headers[ci], "filled": len(filled), "empty": empty, "numeric": False}
        if filled and len(numbers) == len(filled):
            column["numeric"] = True
            column["min"] = min(numbers)
            column["max"] = max(numbers)
            column["mean"] = round(sum(numbers) / len(numbers), 6)
        columns.append(column)

    return {
        "rows": len(data_rows),
        "columns": width,
        "headers": headers[:MAX_COLUMNS],
        "columnStats": columns,
        "truncatedColumns": width > MAX_COLUMNS,
    }
