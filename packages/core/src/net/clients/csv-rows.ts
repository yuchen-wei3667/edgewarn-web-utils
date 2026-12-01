/**
 * Rows of a CSV text: fields split on commas outside double quotes, `""` read as one quote, CRLF or LF
 * line ends. Lines that are empty or start with `#` are skipped. Small and strict enough for the
 * observation and normals files the clients read; not a general CSV library.
 */
export function csvRows(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    let atLineStart = true;
    let skipping = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (skipping) {
            if (ch === '\n') {
                skipping = false;
                atLineStart = true;
            }
            continue;
        }
        if (atLineStart && !quoted && ch === '#') {
            skipping = true;
            continue;
        }
        atLineStart = false;
        if (quoted) {
            if (ch === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i++;
                } else quoted = false;
            } else field += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ',') {
            row.push(field);
            field = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(field);
            if (row.length > 1 || row[0] !== '') rows.push(row);
            row = [];
            field = '';
            atLineStart = true;
        } else field += ch;
    }
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    return rows;
}

/** Rows as records keyed by the header row. */
export function csvRecords(text: string): Record<string, string>[] {
    const [header, ...rows] = csvRows(text);
    if (!header) return [];
    return rows.map((row) => {
        const record: Record<string, string> = {};
        header.forEach((name, k) => {
            record[name] = row[k] ?? '';
        });
        return record;
    });
}
