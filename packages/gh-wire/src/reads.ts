/** Reads of the package. The caller supplies the transport. */

export interface ThreadConnection {
  nodes?: unknown;
  pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
}

/**
 * The thread nodes of all pages. A page without `nodes` is an error, never an empty page. A missing or
 * repeated cursor and more than `maxPages` pages throw, so a payload that cycles fails closed.
 */
export async function readThreadPages(readPage: (after: string | null) => Promise<ThreadConnection | null | undefined>, maxPages: number): Promise<any[]> {
  const nodes: any[] = [];
  let after: string | null = null;
  for (let pages = 0; ; pages += 1) {
    if (pages >= maxPages) {
      throw new Error(`Invalid review-threads GraphQL payload: pagination exceeded ${maxPages} pages without completing`);
    }
    const connection: ThreadConnection | null | undefined = await readPage(after);
    if (!Array.isArray(connection?.nodes)) {
      throw Object.assign(new Error("Could not find review threads in payload"), { recovery: "Run the command again." });
    }
    nodes.push(...connection.nodes);
    if (!connection.pageInfo?.hasNextPage) return nodes;
    const next: unknown = connection.pageInfo.endCursor;
    if (typeof next !== "string" || !next) {
      throw new Error("Invalid review-threads GraphQL payload: pageInfo.hasNextPage is true but endCursor is missing");
    }
    if (next === after) {
      throw new Error("Invalid review-threads GraphQL payload: pagination did not advance (endCursor repeated)");
    }
    after = next;
  }
}
