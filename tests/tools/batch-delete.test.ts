// Several deletes in one call: delete_entity takes { records, confirm } and sends
// two or more records as one QuickBooks batch POST. fetch is stubbed to answer
// that POST, so each test reads the request body the handler really built. No
// case triggers postBatch's resend, so nothing waits.
//
// Invented fixtures only — this repository is public (CLAUDE.md).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import * as deleteHandlers from "../../src/tools/handlers/delete.js";
import type { RecordsArgs, ToolResult } from "../../src/tools/records.js";
import { setOutputMode } from "../../src/utils/output.js";

type Callback<T> = (err: unknown, result: T) => void;
type Rec = Record<string, unknown>;
type RecordsHandler = (client: QuickBooks, args: RecordsArgs) => Promise<ToolResult>;

const deleteEntity = deleteHandlers.handleDeleteEntity as unknown as RecordsHandler;

const EXPENSE = {
  Id: "42",
  SyncToken: "3",
  TxnDate: "2026-06-15",
  PaymentType: "Check",
  TotalAmt: 100.0,
  EntityRef: { value: "7", name: "Acme Supply" },
};

const BILL = {
  Id: "80",
  SyncToken: "5",
  TxnDate: "2026-06-16",
  TotalAmt: 200.0,
  VendorRef: { value: "20", name: "North Freight" },
};

const RECORDS = [
  { entity_type: "expense", id: "42" },
  { entity_type: "bill", id: "80" },
];

// `direct` records every body sent to an entity's own delete endpoint, which is
// what one record uses and a batch must not.
function fakeClient() {
  const reads: string[] = [];
  const direct: unknown[] = [];
  const read = (resource: string, entity: Rec) => (id: string, cb: Callback<unknown>) => {
    reads.push(`${resource} ${id}`);
    cb(null, structuredClone(entity));
  };
  const remove = (body: unknown, cb: Callback<unknown>) => {
    direct.push(body);
    cb(null, {});
  };
  const client = {
    // What qboSend reads off the client to build the batch POST.
    endpoint: "https://qbo.test/v3/company/",
    realmId: "123",
    minorversion: 75,
    token: "SECRET-TOKEN-VALUE",
    getPurchase: read("Purchase", EXPENSE),
    getBill: read("Bill", BILL),
    deletePurchase: remove,
    deleteBill: remove,
  } as unknown as QuickBooks;
  return { client, reads, direct };
}

interface BatchRequest {
  path: string;
  items: Rec[];
}

const realFetch = globalThis.fetch;

/** Answer every batch POST as fully deleted and record each request. */
function stubBatch(): BatchRequest[] {
  const seen: BatchRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const items = (JSON.parse(String(init.body)) as { BatchItemRequest: Rec[] }).BatchItemRequest;
    seen.push({ path: new URL(String(url)).pathname, items });
    const BatchItemResponse = items.map((item) => {
      const resource = Object.keys(item).find((key) => key !== "bId" && key !== "operation")!;
      return { bId: item.bId, [resource]: { Id: (item[resource] as Rec).Id, status: "Deleted" } };
    });
    return new Response(JSON.stringify({ BatchItemResponse }), { status: 200 });
  }) as unknown as typeof fetch;
  return seen;
}

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

beforeEach(() => {
  // HTTP mode keeps the batch result inline instead of writing a report file.
  setOutputMode("http");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setOutputMode("stdio");
});

describe("delete_entity with several records", () => {
  it("delete-mixed-types-batch: an expense and a bill go as one batch POST of Id + SyncToken deletes", async () => {
    const { client, reads, direct } = fakeClient();
    const seen = stubBatch();

    const result = await deleteEntity(client, { records: RECORDS, confirm: true });

    assert.deepEqual(reads.sort(), ["Bill 80", "Purchase 42"]);
    assert.equal(seen.length, 1);
    assert.match(seen[0].path, /\/batch$/);
    assert.deepEqual(seen[0].items, [
      { bId: "0", operation: "delete", Purchase: { Id: "42", SyncToken: "3" } },
      { bId: "1", operation: "delete", Bill: { Id: "80", SyncToken: "5" } },
    ]);
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    const text = textOf(result);
    assert.match(text, /2 deleted, 0 failed, 0 unknown/);
    assert.ok(text.includes("Deleted Expense #42."), text);
    assert.ok(text.includes("Deleted Bill #80."), text);
  });

  it("delete-without-confirm-previews-all: both records are previewed and nothing is sent", async () => {
    const { client, direct } = fakeClient();
    const seen = stubBatch();

    const result = await deleteEntity(client, { records: RECORDS });

    const text = textOf(result);
    assert.ok(text.includes("Record 1 of 2"), text);
    assert.ok(text.includes("Record 2 of 2"), text);
    assert.ok(text.includes("Expense #42 — Acme Supply"), text);
    assert.ok(text.includes("Bill #80 — North Freight"), text);
    assert.ok(text.includes("permanently delete this expense. Call again with confirm=true to delete."), text);
    assert.ok(text.includes("permanently delete this bill. Call again with confirm=true to delete."), text);
    assert.equal(seen.length, 0);
    assert.equal(direct.length, 0);
  });
});
