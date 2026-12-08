// Several purchase orders in one call: the handlers take { records, draft } and
// send two or more records as one QuickBooks batch POST. fetch is stubbed to
// answer that POST, so each test reads the request body the handler really
// built. No case triggers postBatch's resend, so nothing waits.
//
// Invented fixtures only — this repository is public (CLAUDE.md).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { clearLookupCache } from "../../src/client/index.js";
import { deleteEntityCall } from "../../src/tools/handlers/delete.js";
import * as purchaseOrderHandlers from "../../src/tools/handlers/purchase-order.js";
import type { RecordsArgs, ToolResult } from "../../src/tools/records.js";
import { setOutputMode } from "../../src/utils/output.js";

type Callback<T> = (err: unknown, result: T) => void;
type Rec = Record<string, any>;
type RecordsHandler = (client: QuickBooks, args: RecordsArgs) => Promise<ToolResult>;

const createPurchaseOrder = purchaseOrderHandlers.handleCreatePurchaseOrder as unknown as RecordsHandler;
const editPurchaseOrder = purchaseOrderHandlers.handleEditPurchaseOrder as unknown as RecordsHandler;

// What qboSend reads off the client to build the batch POST.
const REST = { endpoint: "https://qbo.test/v3/company/", realmId: "123", minorversion: 75, token: "SECRET-TOKEN-VALUE" };

const NORTH = { value: "20", name: "North Freight" };
const SOUTH = { value: "22", name: "South Haulage" };
const VENDORS = [NORTH, SOUTH].map((v) => ({ Id: v.value, DisplayName: v.name }));
const SUPPLIES = { value: "12", name: "Supplies" };
const ACCOUNTS = [{ Id: SUPPLIES.value, Name: SUPPLIES.name, FullyQualifiedName: SUPPLIES.name, AcctNum: "6000" }];

const accountLine = (amount: number) => ({
  Amount: amount,
  DetailType: "AccountBasedExpenseLineDetail",
  AccountBasedExpenseLineDetail: { AccountRef: SUPPLIES, BillableStatus: "NotBillable" },
});

const storedPo = (id: string, syncToken: string, vendor: typeof NORTH): Rec => ({
  Id: id,
  SyncToken: syncToken,
  TxnDate: "2026-11-02",
  POStatus: "Open",
  VendorRef: vendor,
  TotalAmt: 100,
  Line: [{ Id: "1", LineNum: 1, ...accountLine(100) }],
});

const PURCHASE_ORDERS: Record<string, Rec> = { "600": storedPo("600", "2", NORTH), "610": storedPo("610", "5", SOUTH) };

// `direct` records every body sent to the PurchaseOrder endpoint itself, which
// is what one record uses and a batch must not. No stored purchase order holds
// any Ref no., so the per-record duplicate lookup always passes.
function fakeClient() {
  const direct: Rec[] = [];
  const list = (key: string, rows: unknown[]) => ({ QueryResponse: { [key]: rows } });
  const write = (body: Rec, cb: Callback<unknown>) => {
    direct.push(body);
    cb(null, { ...body, Id: String(body.Id ?? "950"), SyncToken: "9" });
  };
  const client = {
    ...REST,
    findAccounts: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Account", ACCOUNTS)),
    findClasses: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Class", [])),
    findVendors: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Vendor", VENDORS)),
    findPurchaseOrders: (_c: unknown, cb: Callback<unknown>) => cb(null, list("PurchaseOrder", [])),
    getPurchaseOrder: (id: string, cb: Callback<unknown>) =>
      PURCHASE_ORDERS[id]
        ? cb(null, structuredClone(PURCHASE_ORDERS[id]))
        : cb(new Error(`no stored purchase order ${id}`), undefined),
    createPurchaseOrder: write,
    updatePurchaseOrder: write,
  } as unknown as QuickBooks;
  return { client, direct };
}

interface BatchRequest {
  path: string;
  items: Rec[];
}

const realFetch = globalThis.fetch;

/** Answer every batch POST with what `save` books for each item, and record each request. */
function stubBatch(save: (body: Rec, index: number) => Rec): BatchRequest[] {
  const seen: BatchRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const items = (JSON.parse(String(init.body)) as { BatchItemRequest: Rec[] }).BatchItemRequest;
    seen.push({ path: new URL(String(url)).pathname, items });
    const BatchItemResponse = items.map((item, index) => ({
      bId: item.bId,
      PurchaseOrder: save(item.PurchaseOrder as Rec, index),
    }));
    return new Response(JSON.stringify({ BatchItemResponse }), { status: 200 });
  }) as unknown as typeof fetch;
  return seen;
}

/** A create booked exactly as sent, with the Id and total QuickBooks adds. */
const bookedAsSent = (body: Rec, index: number): Rec => ({
  ...body,
  Id: String(951 + index),
  SyncToken: "0",
  TotalAmt: (body.Line as Rec[]).reduce((cents, line) => cents + Math.round(line.Amount * 100), 0) / 100,
});

/** An update booked exactly as sent: the stored purchase order with the body laid over it. */
const updatedAsSent = (body: Rec): Rec => {
  const { sparse: _sparse, ...sent } = body;
  return { ...PURCHASE_ORDERS[body.Id], ...sent, SyncToken: String(Number(body.SyncToken) + 1) };
};

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

const createRecord = (vendor_name: string, extra: Rec = {}): Rec => ({
  vendor_name,
  txn_date: "2026-11-02",
  lines: [{ account_name: "Supplies", amount: 100 }],
  ...extra,
});

/** Assert a call is refused for a Ref no. two of its records share, with nothing sent. */
async function assertSharedRefNoRefused(handler: RecordsHandler, records: Rec[], docNumber: string) {
  const { client, direct } = fakeClient();
  const seen = stubBatch(bookedAsSent);

  await assert.rejects(
    () => handler(client, { records, draft: false }),
    (error: Error) => {
      for (const expected of ["records[0]", "records[1]", docNumber]) {
        assert.ok(error.message.includes(expected), `missing "${expected}" in: ${error.message}`);
      }
      return true;
    }
  );

  assert.equal(seen.length, 0);
  assert.equal(direct.length, 0);
}

beforeEach(() => {
  clearLookupCache();
  // HTTP mode keeps the batch result inline instead of writing a report file.
  setOutputMode("http");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setOutputMode("stdio");
});

describe("create_purchase_order with several records", () => {
  it("po-create-batch: two records go as one batch POST of two PurchaseOrder creates", async () => {
    const { client, direct } = fakeClient();
    const seen = stubBatch(bookedAsSent);

    const result = await createPurchaseOrder(client, {
      records: [createRecord("North Freight", { memo: "first" }), createRecord("South Haulage", { doc_number: "PO3001" })],
      draft: false,
    });

    assert.equal(seen.length, 1);
    assert.match(seen[0].path, /\/batch$/);
    assert.deepEqual(seen[0].items, [
      {
        bId: "0",
        operation: "create",
        PurchaseOrder: {
          VendorRef: NORTH,
          TxnDate: "2026-11-02",
          POStatus: "Open",
          PrivateNote: "first",
          Line: [accountLine(100)],
        },
      },
      {
        bId: "1",
        operation: "create",
        PurchaseOrder: {
          VendorRef: SOUTH,
          TxnDate: "2026-11-02",
          POStatus: "Open",
          DocNumber: "PO3001",
          Line: [accountLine(100)],
        },
      },
    ]);
    assert.equal(direct.length, 0);

    const text = textOf(result);
    assert.ok(!result.isError, text);
    assert.ok(text.includes("2 created, 0 failed, 0 unknown"), text);
    assert.equal(text.split("Purchase Order Created!").length - 1, 2, text);
  });

  it("po-duplicate-doc-number-across-records: two records with one Ref no. are refused, naming both, and nothing is sent", async () => {
    await assertSharedRefNoRefused(
      createPurchaseOrder,
      [createRecord("North Freight", { doc_number: "PO3000" }), createRecord("South Haulage", { doc_number: "PO3000" })],
      "PO3000"
    );
  });

  // The Ref no. is trimmed before it is sent, so padding does not make it a different one.
  it("two Ref nos. that differ only in surrounding spaces are the same one", async () => {
    await assertSharedRefNoRefused(
      createPurchaseOrder,
      [createRecord("North Freight", { doc_number: "PO3000" }), createRecord("South Haulage", { doc_number: " PO3000 " })],
      "PO3000"
    );
  });

  it("records with a blank Ref no. do not collide", async () => {
    const { client } = fakeClient();
    const seen = stubBatch(bookedAsSent);

    const result = await createPurchaseOrder(client, {
      records: [createRecord("North Freight", { doc_number: "" }), createRecord("South Haulage", { doc_number: "" })],
      draft: false,
    });

    assert.equal(seen.length, 1, textOf(result));
    assert.equal(seen[0].items.length, 2);
  });

  it("po-booked-differently-in-batch: only the record booked differently is NOT AS PREVIEWED, and the call is not an error", async () => {
    const { client, direct } = fakeClient();
    stubBatch((body, index) => {
      const saved = bookedAsSent(body, index);
      if (index !== 1) return saved;
      return { ...saved, TotalAmt: 90, Line: [{ ...(body.Line as Rec[])[0], Amount: 90 }] };
    });

    const result = await createPurchaseOrder(client, {
      records: [createRecord("North Freight"), createRecord("South Haulage")],
      draft: false,
    });

    const text = textOf(result);
    assert.ok(!result.isError, text);
    assert.equal(direct.length, 0);
    assert.ok(text.includes("2 created, 0 failed, 0 unknown"), text);

    const at = text.indexOf("Record 2 of 2");
    assert.notEqual(at, -1, text);
    const [first, second] = [text.slice(text.indexOf("Record 1 of 2"), at), text.slice(at)];
    assert.ok(first.includes("Purchase Order Created!"), first);
    assert.ok(!first.includes("NOT AS PREVIEWED"), first);
    assert.ok(second.includes("Purchase Order Created — NOT AS PREVIEWED"), second);
    assert.ok(second.includes("Line 1 amount: sent 100.00, booked 90.00"), second);
    assert.ok(second.includes(deleteEntityCall("purchase_order", "952")), second);
  });
});

describe("edit_purchase_order with several records", () => {
  it("po-edit-batch: two records go as one batch POST of sparse PurchaseOrder updates with their SyncTokens", async () => {
    const { client, direct } = fakeClient();
    const seen = stubBatch(updatedAsSent);

    const result = await editPurchaseOrder(client, {
      records: [{ id: "600", status: "Closed" }, { id: "610", memo: "Load 2" }],
      draft: false,
    });

    assert.equal(seen.length, 1);
    assert.match(seen[0].path, /\/batch$/);
    assert.deepEqual(seen[0].items, [
      { bId: "0", operation: "update", PurchaseOrder: { Id: "600", SyncToken: "2", sparse: true, POStatus: "Closed" } },
      { bId: "1", operation: "update", PurchaseOrder: { Id: "610", SyncToken: "5", sparse: true, PrivateNote: "Load 2" } },
    ]);
    assert.equal(direct.length, 0);

    const text = textOf(result);
    assert.ok(!result.isError, text);
    assert.ok(text.includes("2 updated, 0 failed, 0 unknown"), text);
    assert.equal(text.split("updated successfully.").length - 1, 2, text);
  });

  it("two edits that give one Ref no. to two purchase orders are refused, naming both, and nothing is sent", async () => {
    await assertSharedRefNoRefused(
      editPurchaseOrder,
      [{ id: "600", doc_number: "PO3000" }, { id: "610", doc_number: "PO3000" }],
      "PO3000"
    );
  });
});
