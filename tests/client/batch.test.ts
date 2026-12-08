// Pins postBatch's transport contract: one requestid per call, a single resend
// of a transient failure with the identical body, and every QuickBooks or
// transport failure mapped to per-item failed/unknown outcomes rather than a
// throw. fetch is stubbed per test; the resend delay is 0 so nothing waits.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";
import { postBatch, formatBatchFault } from "../../src/client/batch.js";
import type { BatchItem, BatchOutcome } from "../../src/client/batch.js";
import { newAttemptRecord, withWriteTracking } from "../../src/client/write-barrier.js";

// Invented fixtures only — this repository is public (CLAUDE.md).
const client = {
  endpoint: "https://qbo.test/v3/company/",
  realmId: "123",
  minorversion: 75,
  token: "SECRET-TOKEN-VALUE",
} as unknown as QuickBooks;

const NO_WAIT = { resendDelayMs: 0 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bill(n: number): BatchItem {
  return {
    entity: "Bill",
    operation: "create",
    body: { VendorRef: { value: "1" }, Line: [{ Amount: 100 * n, DetailType: "AccountBasedExpenseLineDetail" }] },
  };
}

const items3: BatchItem[] = [bill(1), bill(2), bill(3)];

interface Seen {
  url: string;
  method: string | undefined;
  body: string | undefined;
}

type Answer = { status: number; body?: string } | { reject: Error };

const realFetch = globalThis.fetch;

/** Stub fetch with one answer per call, in order; records every request. */
function stubFetch(answers: Answer[]): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), method: init?.method, body: init?.body as string | undefined });
    const answer = answers[seen.length - 1];
    if (!answer) throw new Error(`unexpected fetch call #${seen.length}`);
    if ("reject" in answer) throw answer.reject;
    return new Response(answer.body || null, { status: answer.status });
  }) as unknown as typeof fetch;
  return seen;
}

const fault = (code: string, message: string, detail: string, type = "ValidationFault") => ({
  Fault: { type, Error: [{ code, Message: message, Detail: detail }] },
});

function okResponse(entries: unknown[]): Answer {
  return { status: 200, body: JSON.stringify({ BatchItemResponse: entries, time: "2026-01-01T00:00:00Z" }) };
}

const allOk: Answer = okResponse([
  { bId: "0", Bill: { Id: "10", SyncToken: "0" } },
  { bId: "1", Bill: { Id: "11", SyncToken: "0" } },
  { bId: "2", Bill: { Id: "12", SyncToken: "0" } },
]);

function statuses(outcomes: BatchOutcome[]): string[] {
  return outcomes.map((o) => o.status);
}

function requestid(url: string): string | null {
  return new URL(url).searchParams.get("requestid");
}

function failedText(outcome: BatchOutcome): string {
  assert.equal(outcome.status, "failed");
  return formatBatchFault((outcome as Extract<BatchOutcome, { status: "failed" }>).fault);
}

describe("postBatch", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("batch-maps-outcomes-by-bid: ok, failed and unknown outcomes come back in item order", async () => {
    // Response entries deliberately out of order: mapping is by bId, not position.
    stubFetch([
      okResponse([
        { bId: "1", Fault: fault("6000", "A business validation error has occurred", "Missing VendorRef").Fault },
        { bId: "0", Bill: { Id: "10", SyncToken: "0", TotalAmt: 100 } },
      ]),
    ]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.deepEqual(statuses(outcomes), ["ok", "failed", "unknown"]);
    assert.deepEqual((outcomes[0] as Extract<BatchOutcome, { status: "ok" }>).entity, {
      Id: "10",
      SyncToken: "0",
      TotalAmt: 100,
    });
    const text = failedText(outcomes[1]);
    assert.match(text, /ValidationFault/);
    assert.match(text, /6000/);
    assert.match(text, /A business validation error has occurred/);
    assert.match(text, /Missing VendorRef/);
  });

  it("batch-sends-requestid: one POST to /batch with a UUID requestid and BatchItemRequest items", async () => {
    const seen = stubFetch([allOk]);
    await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, "POST");
    const url = new URL(seen[0].url);
    assert.equal(url.origin + url.pathname, "https://qbo.test/v3/company/123/batch");
    assert.match(requestid(seen[0].url) ?? "", UUID);
    const body = JSON.parse(seen[0].body ?? "{}");
    assert.deepEqual(body, {
      BatchItemRequest: items3.map((item, i) => ({ bId: String(i), operation: item.operation, Bill: item.body })),
    });
  });

  it("batch-sends-requestid: each postBatch call generates its own requestid", async () => {
    const seen = stubFetch([allOk, allOk]);
    await postBatch(client, items3, NO_WAIT);
    await postBatch(client, items3, NO_WAIT);
    assert.notEqual(requestid(seen[0].url), requestid(seen[1].url));
  });

  it("batch-resends-same-requestid-on-transient: a 503 is resent once with the same requestid and body", async () => {
    const seen = stubFetch([{ status: 503, body: "" }, allOk]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].body, seen[0].body);
    assert.equal(seen[1].url, seen[0].url);
    assert.match(requestid(seen[1].url) ?? "", UUID);
    assert.deepEqual(statuses(outcomes), ["ok", "ok", "ok"]);
  });

  it("batch-resends-same-requestid-on-transient: a network error is resent once with the same requestid and body", async () => {
    const seen = stubFetch([{ reject: new TypeError("fetch failed") }, allOk]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].body, seen[0].body);
    assert.equal(seen[1].url, seen[0].url);
    assert.deepEqual(statuses(outcomes), ["ok", "ok", "ok"]);
  });

  it("batch-unknown-after-failed-resend: two 503s leave every outcome unknown", async () => {
    const seen = stubFetch([{ status: 503 }, { status: 503 }]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 2);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-unknown-after-failed-resend: a network error on the resend leaves every outcome unknown", async () => {
    const seen = stubFetch([{ status: 503 }, { reject: new TypeError("fetch failed") }]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 2);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-5xx-fault-body-resent: a 500 carrying a top-level Fault is resent and ends unknown, not failed", async () => {
    const body = JSON.stringify(fault("10000", "An application error has occurred", "Internal error", "SystemFault"));
    const seen = stubFetch([
      { status: 500, body },
      { status: 500, body },
    ]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 2);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-non-json-5xx-resent: a 503 with an HTML body is resent and the second response decides", async () => {
    const seen = stubFetch([{ status: 503, body: "<html><body>Service Unavailable</body></html>" }, allOk]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 2);
    assert.deepEqual(statuses(outcomes), ["ok", "ok", "ok"]);
  });

  it("batch-whole-fault-fails-every-record: a 400 with a top-level Fault fails every item with its code", async () => {
    const seen = stubFetch([
      { status: 400, body: JSON.stringify(fault("1040", "Batch request size limit exceeded", "Too many items")) },
    ]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.deepEqual(statuses(outcomes), ["failed", "failed", "failed"]);
    for (const outcome of outcomes) assert.match(failedText(outcome), /1040/);
  });

  it("batch-4xx-without-fault-unknown: a 400 with an empty body leaves every outcome unknown, not resent", async () => {
    const seen = stubFetch([{ status: 400, body: "" }]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-4xx-without-fault-unknown: a 404 with an HTML body leaves every outcome unknown, not resent", async () => {
    const seen = stubFetch([{ status: 404, body: "<html><body>Not Found</body></html>" }]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-4xx-without-fault-unknown: a 400 whose Fault is nested under data leaves every outcome unknown", async () => {
    const seen = stubFetch([
      { status: 400, body: JSON.stringify({ data: fault("6000", "A business validation error has occurred", "Nested") }) },
    ]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-4xx-without-fault-unknown: a 400 whose Fault is a JSON string under body leaves every outcome unknown", async () => {
    const seen = stubFetch([
      { status: 400, body: JSON.stringify({ body: JSON.stringify(fault("6000", "A business validation error has occurred", "Nested")) }) },
    ]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-resend-4xx-unknown: a 503 then a faulted 400 leaves every outcome unknown, not failed", async () => {
    const seen = stubFetch([
      { status: 503 },
      { status: 400, body: JSON.stringify(fault("6000", "A business validation error has occurred", "Duplicate")) },
    ]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 2);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-auth-and-throttle-unknown-no-resend: a bodiless 401 leaves every outcome unknown, not resent", async () => {
    const seen = stubFetch([{ status: 401, body: "" }]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-auth-and-throttle-unknown-no-resend: a 429 leaves every outcome unknown, not resent", async () => {
    const seen = stubFetch([
      { status: 429, body: JSON.stringify(fault("003001", "ThrottleExceeded", "Too many requests", "SERVICE")) },
    ]);
    const outcomes = await postBatch(client, items3, NO_WAIT);
    assert.equal(seen.length, 1);
    assert.deepEqual(statuses(outcomes), ["unknown", "unknown", "unknown"]);
  });

  it("batch-arms-write-barrier: writeIssued is true before the first fetch", async () => {
    const record = newAttemptRecord();
    let armedAtFirstFetch: boolean | undefined;
    globalThis.fetch = (async () => {
      armedAtFirstFetch ??= record.writeIssued;
      return new Response(JSON.stringify({ BatchItemResponse: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await withWriteTracking(record, () => postBatch(client, items3, NO_WAIT));
    assert.equal(armedAtFirstFetch, true);
  });

  it("batch-fault-text-redacts-credentials: a per-item Fault carrying config.headers.Authorization formats without it", async () => {
    stubFetch([
      okResponse([
        {
          bId: "0",
          Fault: {
            type: "ValidationFault",
            Error: [{ code: "6000", Message: "A business validation error has occurred", Detail: "Bad line" }],
            config: { headers: { Authorization: "Bearer SECRET-TOKEN-VALUE" } },
          },
        },
      ]),
    ]);
    const outcomes = await postBatch(client, [bill(1)], NO_WAIT);
    const text = failedText(outcomes[0]);
    assert.match(text, /6000/);
    assert.match(text, /A business validation error has occurred/);
    assert.doesNotMatch(text, /Authorization/);
    assert.doesNotMatch(text, /SECRET-TOKEN-VALUE/);
  });

  it("rejects an item count outside 1 to 30", async () => {
    stubFetch([]);
    await assert.rejects(postBatch(client, [], NO_WAIT));
    await assert.rejects(postBatch(client, Array.from({ length: 31 }, (_, i) => bill(i + 1)), NO_WAIT));
  });
});
