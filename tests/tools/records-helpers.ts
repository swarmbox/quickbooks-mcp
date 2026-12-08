// Shared by the tests of write tools that take { records, draft }.

/**
 * Wrap a tool's flat arguments as one record: { records: [rest], draft }
 * (and confirm likewise), so a test written against the flat shape exercises
 * the records shape unchanged.
 */
export function oneRecord<T extends Record<string, unknown>>(
  args: T
): { records: Array<Omit<T, "draft" | "confirm">>; draft?: boolean; confirm?: boolean } {
  const { draft, confirm, ...rest } = args;
  return {
    records: [rest],
    ...(draft !== undefined && { draft: draft as boolean }),
    ...(confirm !== undefined && { confirm: confirm as boolean }),
  };
}
