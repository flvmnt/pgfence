/**
 * Joining the queries an ORM extractor found into one text to parse, and finding them again in it.
 */

function separatorAfter(piece: string): string {
  // A piece that ends in a `-- comment` would swallow a semicolon on the same line, and with it the
  // next query. (A `--` inside a string also takes this path, which is harmless.)
  return piece.slice(piece.lastIndexOf('\n') + 1).includes('--') ? '\n;\n' : ';\n';
}

export function joinSqlPieces(pieces: readonly string[]): string {
  return pieces.map((piece, index) => (index < pieces.length - 1 ? piece + separatorAfter(piece) : piece)).join('');
}

/** Offset at which each piece starts inside joinSqlPieces(pieces). */
export function sqlPieceOffsets(pieces: readonly string[]): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (const piece of pieces) {
    starts.push(offset);
    offset += piece.length + separatorAfter(piece).length;
  }
  return starts;
}

/** The statement as a step of its own. The semicolon goes on a new line when a comment ends the last one. */
export function terminateStatement(sql: string): string {
  const text = sql.trim().replace(/;$/, '');
  return `${text}${text.slice(text.lastIndexOf('\n') + 1).includes('--') ? '\n' : ''};`;
}
