// Pins runRecords, the shared runner every batch-capable write tool goes
// through: shape checks, planning every record before anything is sent, the
// cross-record checks, the draft/confirm gate, one record straight to its
// direct endpoint, several as one QuickBooks batch POST, and the per-record
// tally after a batch. The spec here is a fake whose plans count their sends;
// fetch is stubbed to answer the batch POST that postBatch makes. No case here
// triggers postBatch's resend (no 5xx, no network error), so nothing waits.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";
import { runRecords } from "../../src/tools/records.js";
import { MAX_RECORDS } from "../../src/tools/record-limits.js";
import { isAuthFault } from "../../src/utils/errors.js";
import { setOutputMode } from "../../src/utils/output.js";

// Invented fixtures only — this repository is public (CLAUDE.md).
const client = {
  endpoint: "https://qbo.test/v3/company/",
  realmId: "123",
  minorversion: 75,
  token: "SECRET-TOKEN-VALUE",
} as unknown as QuickBooks;

type Rec = Record<string, unknown>;
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

interface Calls {
  planned: number[];
  sent: number[];
}

interface FakeOptions {
  operation?: "create" | "update" | "delete";
  gate?: "draft" | "confirm";
  /** Index -> what that record's plan throws. */
  planThrows?: Map<number, unknown>;
  /** Index -> the isError its report returns. */
  reportIsError?: Set<number>;
  checkAcross?: () => string[];
}

/**
 * A fake RecordSpec for Bill. Each record is { n, vendor } (plus id for an
 * update); its plan's body is { VendorRef, TotalAmt: 100 * n }, its preview
 * "Preview of bill n", its identify line "Bill n for <vendor>", and its report
 * "Saved bill <Id>".
 */
function fakeSpec(calls: Calls, options: FakeOptions = {}) {
  return {
    entity: "Bill",
    operation: options.operation ?? "create",
    gate: options.gate ?? "draft",
    ...(options.checkAcross && { checkAcross: options.checkAcross }),
    async plan(_client: QuickBooks, record: Rec) {
      const n = record.n as number;
      calls.planned.push(n);
      const thrown = options.planThrows?.get(n);
      if (thrown !== undefined) throw thrown;
      return {
        body: { VendorRef: { value: "1" }, TotalAmt: 100 * n } as Rec,
        preview: () => `Preview of bill ${n}`,
        async send(_c: QuickBooks): Promise<Rec> {
          calls.sent.push(n);
          return { Id: String(10 + n), SyncToken: "0" };
        },
        report: (saved: Rec) =>
          options.reportIsError?.has(n)
            ? { text: `NOT AS PREVIEWED: bill ${String(saved.Id)}`, isError: true }
            : { text: `Saved bill ${String(saved.Id)}` },
        identify: () => `Bill ${n} for ${String(record.vendor)}`,
      };
    },
  };
}

function records(count: number): Rec[] {
  return Array.from({ length: count }, (_, n) => ({ n, vendor: n % 2 === 0 ? "North Supply" : "South Supply" }));
}

function newCalls(): Calls {
  return { planned: [], sent: [] };
}

interface Seen {
  url: string;
  body: string | undefined;
}

const realFetch = globalThis.fetch;

/** Stub fetch with one answer per call, in order; records every request. */
function stubFetch(answers: Array<{ status: number; body?: string }>): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), body: init?.body as string | undefined });
    const answer = answers[seen.length - 1];
    if (!answer) throw new Error(`unexpected fetch call #${seen.length}`);
    return new Response(answer.body || null, { status: answer.status });
  }) as unknown as typeof fetch;
  return seen;
}

function batchAnswer(entries: unknown[]): { status: number; body: string } {
  return { status: 200, body: JSON.stringify({ BatchItemResponse: entries, time: "2026-01-01T00:00:00Z" }) };
}

const savedEntry = (bId: string, id: string, extra: Rec = {}) => ({ bId, Bill: { Id: id, SyncToken: "0", ...extra } });

const faultEntry = (bId: string, detail: string) => ({
  bId,
  Fault: {
    type: "ValidationFault",
    Error: [{ code: "6000", Message: "A business validation error has occurred", Detail: detail }],
  },
});

function text(result: ToolResult): string {
  return result.content.map((c) => c.text).join("\n");
}

/**
 * The text of a call that failed, whether runRecords rejected or resolved an
 * isError result; fails the test when the call succeeded.
 */
async function failureText(call: Promise<unknown>): Promise<string> {
  let result: unknown;
  try {
    result = await call;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const tool = result as ToolResult;
  assert.equal(tool.isError, true, `expected the call to fail, got: ${JSON.stringify(result)}`);
  return text(tool);
}

const NOTHING_SENT = /nothing (was|has been) sent/i;

describe("runRecords", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("records-one-record-sends-direct: one record goes through plan.send and returns exactly its report", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const result = (await runRecords(client, { records: records(1), draft: false }, fakeSpec(calls))) as ToolResult;
    assert.deepEqual(calls.sent, [0]);
    assert.equal(seen.length, 0);
    assert.equal(text(result), "Saved bill 10");
    assert.ok(!result.isError);
  });

  it("records-many-records-one-batch: three records go as one batch POST with bIds 0, 1 and 2", async () => {
    const seen = stubFetch([batchAnswer([savedEntry("0", "10"), savedEntry("1", "11"), savedEntry("2", "12")])]);
    const calls = newCalls();
    await runRecords(client, { records: records(3), draft: false }, fakeSpec(calls));
    assert.equal(seen.length, 1);
    assert.match(new URL(seen[0].url).pathname, /\/batch$/);
    const body = JSON.parse(seen[0].body ?? "{}");
    assert.deepEqual(body.BatchItemRequest, [0, 1, 2].map((n) => ({
      bId: String(n),
      operation: "create",
      Bill: { VendorRef: { value: "1" }, TotalAmt: 100 * n },
    })));
    assert.deepEqual(calls.sent, []);
  });

  it("records-preflight-lists-every-error: records 1 and 3 failing to plan are both named and nothing is sent", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const spec = fakeSpec(calls, {
      planThrows: new Map<number, unknown>([
        [1, new Error("Amount 10.001 has more than 2 decimal places")],
        [3, new Error("Account not found: 4000 Sales")],
      ]),
    });
    const message = await failureText(runRecords(client, { records: records(5), draft: false }, spec));
    assert.match(message, /records\[1\]/);
    assert.match(message, /Amount 10\.001 has more than 2 decimal places/);
    assert.match(message, /records\[3\]/);
    assert.match(message, /Account not found: 4000 Sales/);
    assert.match(message, NOTHING_SENT);
    assert.doesNotMatch(message, /records\[(0|2|4)\]/);
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-one-record-error-unwrapped: one record's planner error is rethrown unchanged", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const thrown = new Error("Vendor not found: North Supply");
    const spec = fakeSpec(calls, { planThrows: new Map<number, unknown>([[0, thrown]]) });
    await assert.rejects(runRecords(client, { records: records(1), draft: false }, spec), (error: unknown) => {
      assert.equal(error, thrown);
      assert.equal((error as Error).message, "Vendor not found: North Supply");
      return true;
    });
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-preflight-auth-fault-propagates: an auth fault from any planner is rethrown unwrapped", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const authFault = {
      Fault: { type: "AUTHENTICATION", Error: [{ code: "3200", Message: "message=AuthenticationFailed" }] },
    };
    const spec = fakeSpec(calls, {
      planThrows: new Map<number, unknown>([
        [0, new Error("Account not found: 4000 Sales")],
        [2, authFault],
      ]),
    });
    await assert.rejects(runRecords(client, { records: records(3), draft: false }, spec), (error: unknown) => {
      assert.equal(isAuthFault(error), true);
      assert.equal(error, authFault);
      return true;
    });
    assert.equal(seen.length, 0);
  });

  it("records-check-across-blocks-send: a checkAcross error fails the call and nothing is sent", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const spec = fakeSpec(calls, { checkAcross: () => ["records[0] and records[1] use different currencies"] });
    const message = await failureText(runRecords(client, { records: records(2), draft: false }, spec));
    assert.match(message, /records\[0\] and records\[1\] use different currencies/);
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-duplicate-id-refused: two update records with the same id are refused, naming both", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const recs = [
      { n: 0, vendor: "North Supply", id: "7" },
      { n: 1, vendor: "South Supply", id: "8" },
      { n: 2, vendor: "North Supply", id: "7" },
    ];
    const message = await failureText(
      runRecords(client, { records: recs, draft: false }, fakeSpec(calls, { operation: "update" }))
    );
    assert.match(message, /records\[0\]/);
    assert.match(message, /records\[2\]/);
    assert.match(message, /\b7\b/);
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-draft-sends-nothing: three drafts preview under Record n of 3 headers and nothing is sent", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const result = (await runRecords(client, { records: records(3), draft: true }, fakeSpec(calls))) as ToolResult;
    const out = text(result);
    let cursor = 0;
    for (const n of [0, 1, 2]) {
      const header = out.indexOf(`Record ${n + 1} of 3`, cursor);
      assert.ok(header >= cursor, `missing "Record ${n + 1} of 3" in order:\n${out}`);
      const preview = out.indexOf(`Preview of bill ${n}`, header);
      assert.ok(preview > header, `missing preview ${n} after its header:\n${out}`);
      cursor = preview;
    }
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-draft-sends-nothing: one draft returns exactly the plan's preview", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const result = (await runRecords(client, { records: records(1), draft: true }, fakeSpec(calls))) as ToolResult;
    assert.equal(text(result), "Preview of bill 0");
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-draft-sends-nothing: a confirm-gated spec sends nothing without confirm", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const spec = fakeSpec(calls, { operation: "delete", gate: "confirm" });
    const result = (await runRecords(client, { records: records(1) }, spec)) as ToolResult;
    assert.equal(text(result), "Preview of bill 0");
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-over-cap-refused: 31 records are refused stating the limit of 30, before any plan", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    assert.equal(MAX_RECORDS, 30);
    const message = await failureText(runRecords(client, { records: records(31), draft: false }, fakeSpec(calls)));
    assert.match(message, /\b30\b/);
    assert.deepEqual(calls.planned, []);
    assert.equal(seen.length, 0);
  });

  it("records-zero-refused: an empty records array is refused and nothing is sent", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    const message = await failureText(runRecords(client, { records: [], draft: false }, fakeSpec(calls)));
    assert.match(message, /at least one record/i);
    assert.deepEqual(calls.planned, []);
    assert.deepEqual(calls.sent, []);
    assert.equal(seen.length, 0);
  });

  it("records-json-string-records: a JSON string of a two-element array is planned and previewed like an array", async () => {
    stubFetch([]);
    const calls = newCalls();
    const recs = records(2);
    const fromString = (await runRecords(
      client,
      { records: JSON.stringify(recs), draft: true },
      fakeSpec(calls)
    )) as ToolResult;
    assert.deepEqual([...calls.planned].sort(), [0, 1]);
    const fromArray = (await runRecords(client, { records: recs, draft: true }, fakeSpec(newCalls()))) as ToolResult;
    assert.equal(text(fromString), text(fromArray));
    assert.match(text(fromString), /Record 2 of 2/);
    assert.deepEqual(calls.sent, []);
  });

  it("records-json-string-records: a string that is not a JSON array is refused", async () => {
    const seen = stubFetch([]);
    const calls = newCalls();
    await failureText(runRecords(client, { records: JSON.stringify({ n: 0, vendor: "North Supply" }), draft: true }, fakeSpec(calls)));
    await failureText(runRecords(client, { records: "not json", draft: true }, fakeSpec(calls)));
    assert.deepEqual(calls.planned, []);
    assert.equal(seen.length, 0);
  });

  it("records-partial-commit-tally: ok, failed and unknown outcomes give a tally line then one block per record", async () => {
    // bId 2 is missing from the response, so record 2's outcome is unknown.
    stubFetch([batchAnswer([savedEntry("0", "10"), faultEntry("1", "Missing VendorRef")])]);
    const calls = newCalls();
    const result = (await runRecords(client, { records: records(3), draft: false }, fakeSpec(calls))) as ToolResult;
    assert.ok(!result.isError);
    const out = text(result);
    const [first] = out.split("\n");
    assert.match(first, /\b1 created\b/);
    assert.match(first, /\b1 failed\b/);
    assert.match(first, /\b1 unknown\b/);
    assert.match(first, /resend only the failed/i);

    const ok = out.indexOf("Saved bill 10");
    const failed = out.indexOf("Bill 1 for South Supply");
    const unknown = out.indexOf("Bill 2 for North Supply");
    assert.ok(ok > first.length - 1, `record 0's report missing:\n${out}`);
    assert.ok(failed > ok, `record 1's block (with its identify line) must follow record 0's:\n${out}`);
    assert.ok(unknown > failed, `record 2's block (with its identify line) must follow record 1's:\n${out}`);
    const failedBlock = out.slice(failed, unknown);
    assert.match(failedBlock, /6000/);
    assert.match(failedBlock, /Missing VendorRef/);
    assert.deepEqual(calls.sent, []);
  });

  it("records-nothing-ok-is-error: two failed outcomes make the result isError", async () => {
    stubFetch([batchAnswer([faultEntry("0", "Missing VendorRef"), faultEntry("1", "Missing VendorRef")])]);
    const result = (await runRecords(client, { records: records(2), draft: false }, fakeSpec(newCalls()))) as ToolResult;
    assert.equal(result.isError, true);
    const out = text(result);
    assert.match(out, /Bill 0 for North Supply/);
    assert.match(out, /Bill 1 for South Supply/);
  });

  it("records-nothing-ok-is-error: an ok record whose report is isError is not clean", async () => {
    stubFetch([batchAnswer([savedEntry("0", "10"), faultEntry("1", "Missing VendorRef")])]);
    const spec = fakeSpec(newCalls(), { reportIsError: new Set([0]) });
    const result = (await runRecords(client, { records: records(2), draft: false }, spec)) as ToolResult;
    assert.equal(result.isError, true);
    assert.match(text(result), /NOT AS PREVIEWED: bill 10/);
  });

  it("records-one-record-passes-report-iserror: one record's isError report is returned exactly", async () => {
    stubFetch([]);
    const spec = fakeSpec(newCalls(), { reportIsError: new Set([0]) });
    const result = (await runRecords(client, { records: records(1), draft: false }, spec)) as ToolResult;
    assert.equal(result.isError, true);
    assert.equal(text(result), "NOT AS PREVIEWED: bill 10");
  });

  it("records-all-unknown-message: every record unknown says so, says to check QuickBooks, and lists each identify line", async () => {
    stubFetch([batchAnswer([])]);
    const result = (await runRecords(client, { records: records(2), draft: false }, fakeSpec(newCalls()))) as ToolResult;
    assert.equal(result.isError, true);
    const out = text(result);
    assert.match(out, /unknown/i);
    assert.match(out, /check QuickBooks/i);
    assert.match(out, /Bill 0 for North Supply/);
    assert.match(out, /Bill 1 for South Supply/);
  });

  it("records-raw-outcomes-not-inline-http: in HTTP mode a batch result is the summary only, no inline JSON", async () => {
    setOutputMode("http");
    try {
      stubFetch([
        batchAnswer([
          savedEntry("0", "10", { PrivateNote: "RAW-ENTITY-MARKER" }),
          savedEntry("1", "11", { PrivateNote: "RAW-ENTITY-MARKER" }),
        ]),
      ]);
      const result = (await runRecords(client, { records: records(2), draft: false }, fakeSpec(newCalls()))) as ToolResult;
      assert.equal(result.content.length, 1);
      const out = text(result);
      assert.match(out, /Saved bill 10/);
      assert.match(out, /Saved bill 11/);
      assert.doesNotMatch(out, /RAW-ENTITY-MARKER/);
      assert.doesNotMatch(out, /"SyncToken"/);
    } finally {
      setOutputMode("stdio");
    }
  });
});
