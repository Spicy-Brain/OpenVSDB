// Text in and out of the cell editor and the value viewer.

/**
 * A text area reports every line break as `\n`. Give the text around what was
 * changed its own breaks back, and new ones the kind the text began with.
 */
export function restoreLineBreaks(original: string, edited: string): string {
  const breaks = /\r\n|\r|\n/g;
  const shown = original.replace(breaks, '\n');
  const kind = original.match(breaks)?.[0] ?? '\n';

  const shorter = Math.min(shown.length, edited.length);
  let start = 0;
  while (start < shorter && shown[start] === edited[start]) {
    start += 1;
  }
  let end = 0;
  while (end < shorter - start && shown.at(-1 - end) === edited.at(-1 - end)) {
    end += 1;
  }

  const originalStart = positionIn(original, start);
  const originalEnd = positionIn(original, shown.length - end);
  return (
    original.slice(0, originalStart) +
    edited.slice(start, edited.length - end).replaceAll('\n', kind) +
    original.slice(originalEnd)
  );
}

/** Where in `text` the character is that comes at `position` if every break counts as one. */
function positionIn(text: string, position: number): number {
  let extra = 0;
  for (let at = text.indexOf('\r\n'); at !== -1 && at - extra < position; at = text.indexOf('\r\n', at + 2)) {
    extra += 1;
  }
  return position + extra;
}

/**
 * Lay out valid JSON over several lines. Parsing and printing it would round
 * numbers, drop zeros, and merge keys that occur twice.
 */
export function indentJson(json: string): string {
  let depth = 0;
  const newLine = () => `\n${'  '.repeat(depth)}`;
  return json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|\s+|[[{]\s*[\]}]|[[\]{},:]/g, (token) => {
    switch (token[0]) {
      case '"':
        return token;
      case '{':
      case '[':
        if (token.length > 1) {
          return token[0] + token.at(-1);
        }
        depth += 1;
        return token + newLine();
      case '}':
      case ']':
        depth -= 1;
        return newLine() + token;
      case ',':
        return token + newLine();
      case ':':
        return ': ';
      default:
        return '';
    }
  });
}
