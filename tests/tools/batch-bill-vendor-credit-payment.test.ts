// Several bills, vendor credits or bill payments in one call: the handlers take
// { records, draft } and send two or more records as one QuickBooks batch POST.
// fetch is stubbed to answer that POST, so each test reads the request body the
// handler really built. No case triggers postBatch's resend, so nothing waits.
//
// Invented fixtures only — this repository is public (CLAUDE.md).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { clearLookupCache } from "../../src/client/index.js";
import * as billHandlers from "../../src/tools/handlers/bill.js";
import * as vendorCreditHandlers from "../../src/tools/handlers/vendor-credit.js";
import * as billPaymentHandlers from "../../src/tools/handlers/bill-payment.js";
import type { RecordsArgs, ToolResult } from "../../src/tools/records.js";
import { setOutputMode } from "../../src/utils/output.js";
import { fakeClient as billPaymentClient } from "./bill-payment-fixtures.js";
import { departmentFinders } from "./department-fixtures.js";
import { oneRecord } from "./records-helpers.js";

type Callback<T> = (err: unknown, result: T) => void;
type Rec = Record<string, unknown>;
type RecordsHandler = (client: QuickBooks, args: RecordsArgs) => Promise<ToolResult>;

const createBill = billHandlers.handleCreateBill as unknown as RecordsHandler;
const editBill = billHandlers.handleEditBill as unknown as RecordsHandler;
const createVendorCredit = vendorCreditHandlers.handleCreateVendorCredit as unknown as RecordsHandler;
const editVendorCredit = vendorCreditHandlers.handleEditVendorCredit as unknown as RecordsHandler;
const createBillPayment = billPaymentHandlers.handleCreateBillPayment as unknown as RecordsHandler;

// What qboSend reads off the client to build the batch POST.
const REST = { endpoint: "https://qbo.test/v3/company/", realmId: "123", minorversion: 75, token: "SECRET-TOKEN-VALUE" };

const ACCOUNTS = [
  { Id: "12", Name: "Supplies", FullyQualifiedName: "Supplies", AcctNum: "6000", AccountType: "Expense" },
  { Id: "14", Name: "Repairs", FullyQualifiedName: "Repairs", AcctNum: "6100", AccountType: "Expense" },
];
const NORTH = { value: "20", name: "North Freight" };
const SOUTH = { value: "21", name: "South Dairy" };
const VENDORS = [NORTH, SOUTH].map((v) => ({ Id: v.value, DisplayName: v.name }));

const accountLine = (amount: number) => ({
  Id: "1",
  LineNum: 1,
  Amount: amount,
  DetailType: "AccountBasedExpenseLineDetail",
  AccountBasedExpenseLineDetail: { AccountRef: { value: "12", name: "Supplies" }, BillableStatus: "NotBillable" },
});

/** A stored bill or vendor credit: the two share every field these edits read. */
const stored = (id: string, syncToken: string, vendor: typeof NORTH) => ({
  Id: id,
  SyncToken: syncToken,
  TxnDate: "2026-01-15",
  VendorRef: vendor,
  Line: [accountLine(100)],
});

const BILLS: Record<string, Rec> = { "800": stored("800", "3", NORTH), "810": stored("810", "7", SOUTH) };
const VENDOR_CREDITS: Record<string, Rec> = { "900": stored("900", "2", NORTH), "910": stored("910", "5", SOUTH) };

// `direct` records every body sent to an entity's own endpoint, which is what
// one record uses and a batch must not.
function fakeClient() {
  const direct: Rec[] = [];
  const list = (key: string, rows: unknown[]) => ({ QueryResponse: { [key]: rows } });
  const write = (body: Rec, cb: Callback<unknown>) => {
    direct.push(body);
    cb(null, { Id: String(body.Id ?? "950"), SyncToken: "9" });
  };
  const read = (table: Record<string, Rec>) => (id: string, cb: Callback<unknown>) =>
    table[id] ? cb(null, structuredClone(table[id])) : cb(new Error(`no stored record ${id}`), undefined);
  const client = {
    ...REST,
    ...departmentFinders(),
    findAccounts: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Account", ACCOUNTS)),
    findClasses: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Class", [])),
    findVendors: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Vendor", VENDORS)),
    getBill: read(BILLS),
    getVendorCredit: read(VENDOR_CREDITS),
    createBill: write,
    updateBill: write,
    createVendorCredit: write,
    updateVendorCredit: write,
  } as unknown as QuickBooks;
  return { client, direct };
}

interface BatchRequest {
  path: string;
  items: Rec[];
}

const realFetch = globalThis.fetch;

/**
 * Answer every batch POST as fully saved under `entity`, and record each request.
 * `saved` builds the entity QuickBooks returns for one item.
 */
function stubBatch(
  entity: string,
  saved: (item: Rec, index: number) => Rec = (_item, index) => ({ Id: String(901 + index), SyncToken: "9" })
): BatchRequest[] {
  const seen: BatchRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const items = (JSON.parse(String(init.body)) as { BatchItemRequest: Rec[] }).BatchItemRequest;
    seen.push({ path: new URL(String(url)).pathname, items });
    const BatchItemResponse = items.map((item, index) => ({ bId: item.bId, [entity]: saved(item, index) }));
    return new Response(JSON.stringify({ BatchItemResponse }), { status: 200 });
  }) as unknown as typeof fetch;
  return seen;
}

/** A body as it looks on the wire (JSON drops undefined fields). */
const wire = (body: Rec): Rec => JSON.parse(JSON.stringify(body)) as Rec;

/** The body each record sends on its own, taken from one-record calls to the direct endpoint. */
async function singleCallBodies(handler: RecordsHandler, records: Rec[]): Promise<Rec[]> {
  const bodies: Rec[] = [];
  for (const record of records) {
    const { client, direct } = fakeClient();
    await handler(client, oneRecord({ ...record, draft: false }));
    assert.equal(direct.length, 1);
    bodies.push(wire(direct[0]));
  }
  return bodies;
}

function onlyBatch(seen: BatchRequest[]): Rec[] {
  assert.equal(seen.length, 1);
  assert.match(seen[0].path, /\/batch$/);
  return seen[0].items;
}

/** The items a batch of `bodies` should hold, in record order. */
const batchItems = (operation: "create" | "update", entity: string, bodies: Rec[]) =>
  bodies.map((body, index) => ({ bId: String(index), operation, [entity]: body }));

/** The sparse-update fields of each item's `entity` body. */
const sparseFields = (items: Rec[], entity: string) =>
  items.map((item) => {
    const { Id, SyncToken, sparse, VendorRef } = item[entity] as Rec;
    return { Id, SyncToken, sparse, VendorRef };
  });

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

/** The shape every two-record create shares: one POST of today's two bodies, nothing sent directly. */
async function assertCreateBatch(handler: RecordsHandler, entity: string, records: Rec[], heading: string) {
  const bodies = await singleCallBodies(handler, records);
  const { client, direct } = fakeClient();
  const seen = stubBatch(entity);

  const result = await handler(client, { records, draft: false });

  const items = onlyBatch(seen);
  assert.deepEqual(items, batchItems("create", entity, bodies));
  assert.deepEqual(
    items.map((item) => (item[entity] as Rec).VendorRef),
    [NORTH, SOUTH]
  );
  assert.equal(direct.length, 0);
  assert.ok(!result.isError);
  assert.match(textOf(result), /2 created, 0 failed, 0 unknown/);
  assert.equal(occurrences(textOf(result), heading), 2);
}

const CREATE_RECORDS = [
  { vendor_name: "North Freight", txn_date: "2026-01-15", memo: "first", lines: [{ account_name: "6000", amount: 100 }] },
  { vendor_name: "South Dairy", txn_date: "2026-01-16", doc_number: "B-2", lines: [{ account_name: "6100", amount: 200 }] },
];

beforeEach(() => {
  clearLookupCache();
  // HTTP mode keeps the batch result inline instead of writing a report file.
  setOutputMode("http");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setOutputMode("stdio");
});

describe("create_bill with several records", () => {
  it("bill-create-batch: two records go as one batch POST of two Bill creates", async () => {
    await assertCreateBatch(createBill, "Bill", CREATE_RECORDS, "Bill Created!");
  });
});

describe("edit_bill with several records", () => {
  it("bill-edit-batch: two records go as one batch POST of sparse Bill updates with SyncToken and VendorRef", async () => {
    const records = [
      { id: "800", memo: "first" },
      { id: "810", lines: [{ line_id: "1", amount: 250 }] },
    ];
    const bodies = await singleCallBodies(editBill, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch("Bill");

    const result = await editBill(client, { records, draft: false });

    const items = onlyBatch(seen);
    assert.deepEqual(items, batchItems("update", "Bill", bodies));
    assert.deepEqual(sparseFields(items, "Bill"), [
      { Id: "800", SyncToken: "3", sparse: true, VendorRef: NORTH },
      { Id: "810", SyncToken: "7", sparse: true, VendorRef: SOUTH },
    ]);
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 updated, 0 failed, 0 unknown/);
  });
});

describe("create_vendor_credit with several records", () => {
  it("vendor-credit-create-batch: two records go as one batch POST of two VendorCredit creates", async () => {
    await assertCreateBatch(createVendorCredit, "VendorCredit", CREATE_RECORDS, "Vendor Credit Created!");
  });
});

describe("edit_vendor_credit with several records", () => {
  it("vendor-credit-edit-batch: two records go as one batch POST of sparse VendorCredit updates with SyncTokens", async () => {
    const records = [
      { id: "900", memo: "first" },
      { id: "910", lines: [{ line_id: "1", amount: 250 }] },
    ];
    const bodies = await singleCallBodies(editVendorCredit, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch("VendorCredit");

    const result = await editVendorCredit(client, { records, draft: false });

    const items = onlyBatch(seen);
    assert.deepEqual(items, batchItems("update", "VendorCredit", bodies));
    assert.deepEqual(sparseFields(items, "VendorCredit"), [
      { Id: "900", SyncToken: "2", sparse: true, VendorRef: NORTH },
      { Id: "910", SyncToken: "5", sparse: true, VendorRef: SOUTH },
    ]);
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 updated, 0 failed, 0 unknown/);
  });
});

describe("edit_bill draft with several records", () => {
  it("previews each record with the terms its preview looks up, and sends nothing", async () => {
    const { client, direct } = fakeClient();
    let termLookups = 0;
    Object.assign(client, {
      getBill: (id: string, cb: Callback<unknown>) => cb(null, { ...BILLS[id], SalesTermRef: { value: "3" } }),
      findTerms: (...args: unknown[]) => {
        termLookups++;
        const Term = [{ Id: "3", Name: "Net 30", Type: "STANDARD", DueDays: 30 }];
        (args[args.length - 1] as Callback<unknown>)(null, { QueryResponse: { Term } });
      },
    });
    const seen = stubBatch("Bill");

    const result = await editBill(client, {
      records: [{ id: "800", txn_date: "2026-01-20" }, { id: "810", txn_date: "2026-01-21" }],
    });

    const text = textOf(result);
    assert.equal(occurrences(text, "DRAFT - Bill Edit Preview"), 2, text);
    assert.equal(occurrences(text, "Note: this bill's terms are Net 30"), 2, text);
    assert.equal(termLookups, 1);
    assert.equal(seen.length, 0);
    assert.equal(direct.length, 0);
  });
});

describe("create_bill_payment with several records", () => {
  const records = [
    { vendor_name: "North Produce", txn_date: "2026-07-15", payment_account: "1010", bills: [{ bill_id: "101" }] },
    { vendor_name: "North Produce", txn_date: "2026-07-16", payment_account: "1010", bills: [{ bill_id: "103" }] },
  ];

  it("bill-payment-create-batch: two records go as one batch POST, and each saved payment is checked against what was sent", async () => {
    const bodies: Rec[] = [];
    for (const record of records) {
      const single = billPaymentClient();
      await createBillPayment(single.client, oneRecord({ ...record, draft: false }));
      assert.equal(single.sent.length, 1);
      bodies.push(wire(single.sent[0]));
    }

    const fake = billPaymentClient();
    Object.assign(fake.client, REST);
    let callsAtPost: string[] = [];
    // QuickBooks books the first payment as sent and the second one short.
    const seen = stubBatch("BillPayment", (item, index) => {
      callsAtPost = [...fake.calls];
      const sent = item.BillPayment as Rec;
      const short = { TotalAmt: 90, Line: [{ Amount: 90, LinkedTxn: [{ TxnId: "103", TxnType: "Bill" }] }] };
      return { ...sent, Id: String(951 + index), SyncToken: "0", ...(index === 1 && short) };
    });

    const result = await createBillPayment(fake.client, { records, draft: false });

    assert.deepEqual(onlyBatch(seen), batchItems("create", "BillPayment", bodies));
    assert.equal(fake.callsTo("createBillPayment"), 0);
    assert.deepEqual(fake.calls, callsAtPost, "the applied-amount check makes no further QuickBooks call");

    const text = textOf(result);
    assert.ok(!result.isError, text);
    assert.match(text, /2 created, 0 failed, 0 unknown/);
    assert.equal(occurrences(text, "Bill Payment Created!"), 1, text);
    assert.equal(occurrences(text, "Bill Payment Created — NOT AS PREVIEWED"), 1, text);
    assert.ok(text.includes("QuickBooks created bill payment 952 but booked it differently"), text);
    assert.ok(text.includes("Bill 103: sent $100.00, booked $90.00"), text);
    assert.ok(text.includes('delete_entity (records: [{ entity_type: "bill_payment", id: "952" }], confirm: true)'), text);
  });
});
