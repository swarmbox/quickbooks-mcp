// The per-call record limit for batch-capable write tools. A leaf module that
// imports nothing, so a schema module can import the limit without pulling in
// the QuickBooks client.

/**
 * Most records one write-tool call takes. Two or more records go to QuickBooks
 * as one batch POST, and QuickBooks refuses a batch of more than 30 items, so
 * the limit is QuickBooks' own batch cap; larger sets are split across calls by
 * the caller.
 */
export const MAX_RECORDS = 30;
