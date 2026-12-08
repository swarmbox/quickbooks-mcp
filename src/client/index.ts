// Barrel export for client module

export { promisify, promisifyWrite } from './promisify.js';
export {
  getClient,
  clearCredentialsCache,
  isAuthError,
  getCompanyIdValue,
} from './auth.js';
export { qboRequest, qboQuery, qboSend } from './rest.js';
export type { QboResponse } from './rest.js';
export { postBatch, formatBatchFault } from './batch.js';
export type { BatchItem, BatchOutcome, PostBatchOptions } from './batch.js';
export { newAttemptRecord, withWriteTracking, markWriteIssued } from './write-barrier.js';
export type { AttemptRecord } from './write-barrier.js';
export { withRetry, isRetryableError } from './throttle.js';
export {
  clearLookupCache,
  getDepartmentCache,
  getClassCache,
  getAccountCache,
  loadAllAccounts,
  invalidateAccountCache,
  getVendorCache,
  rememberVendor,
  getTermCache,
  describeTermRef,
  getEmployeeCache,
  resolveAccount,
  resolveVendor,
  resolveItem,
  resolveItemExact,
  resolveCustomer,
  resolveDepartmentId,
  collectAccountTree,
} from './cache.js';
export {
  resolveAccountRef,
  resolveVendorRef,
  resolveVendorRefExact,
  resolveEmployeeRef,
  resolveTermRef,
  termDueDays,
  resolveClassRef,
  findDepartment,
  resolveDepartmentRef,
  normalizeEntityKind,
  ENTITY_KINDS,
  toQboRef,
} from './refs.js';
export type {
  AccountRef,
  VendorRef,
  TermRef,
  EntityKind,
  ResolvedEntityRef,
  ResolveAccountOptions,
} from './refs.js';
export { findDisplayNameHolders } from './display-names.js';
export type { DisplayNameHolder } from './display-names.js';
export {
  resolveEntityRef,
  resolveCustomerRef,
  resolveEntityInput,
  resolveCustomerInput,
  resolveItemInput,
  resolveClassInput,
  resolveDepartmentInput,
  CLEARED_REF,
  toDepositEntity,
  toJournalEntryEntity,
  toPurchaseEntityRef,
} from './entity-refs.js';
export type {
  EntityInputResult,
  EntityLineInput,
  CustomerLineInput,
  ItemLineInput,
  ClassLineInput,
  DepartmentInput,
} from './entity-refs.js';
