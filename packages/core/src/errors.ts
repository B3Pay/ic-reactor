/**
 * One error type for every failure an ic-reactor call reports, and the
 * classifier that turns what `@icp-sdk/core` throws into it.
 *
 * The question a UI has to answer after a failed write is not "what went
 * wrong" but "did it happen anyway". Every {@link ReactorError} therefore
 * carries `mayHaveExecuted`, derived here from the failure and the call mode
 * so that no application has to read reject codes or HTTP statuses itself.
 *
 * Only {@link ReactorError}, {@link ReactorErrorKind} and
 * {@link isReactorError} are part of the package entry. Everything else in
 * this module is internal and exported only for the client that builds on it.
 *
 * @module
 */
import { MANAGEMENT_CANISTER } from "./management.js"
import { isServer } from "./runtime.js"
import type { Canister, ErrorOf } from "./types.js"

/**
 * What kind of failure a {@link ReactorError} reports.
 *
 * - `invalid_args`: the arguments could not be encoded, or the target canister
 *   id could not be resolved. Nothing was sent.
 * - `unauthenticated`: an update was attempted while not signed in. Nothing was
 *   sent.
 * - `not_delivered`: nothing that matters ran. Either the request was refused
 *   or never taken in (the replica or a boundary node turned it away, or the
 *   system could not take it in), or it was a query, which changes nothing, and
 *   no answer came back. A failed query may well have reached the canister,
 *   so `mayHaveExecuted` carries the guarantee: it is `false` on every
 *   `not_delivered`, because a refused update never ran and a query changes
 *   nothing.
 * - `outcome_unknown`: an update went out and no trustworthy answer came back,
 *   so the canister may or may not have run it. So does a re-send of a write
 *   `client.resendOf()` offered that did not run, refused before it went out
 *   or turned away: the write it re-sends may have run all the same. Its
 *   `code`, `httpStatus` and `rejectCode` say why the re-send did not run
 *   (such as `caller_changed`, `target_changed` or `arg_changed`), and its
 *   `cause` is the re-send's own error. An attempt of a mutation that
 *   TanStack Query makes for a `retry`, after an attempt that may have
 *   executed, has this kind too: it is not sent (`retried_write`), and its
 *   `cause` is that attempt's error.
 * - `rejected`: the IC or the canister rejected the call; `rejectCode` says which.
 * - `invalid_reply`: a reply arrived but did not decode as the method's result.
 * - `canister_err`: the canister ran the call and replied with the `Err` arm of
 *   its result; `err` is typed. The outcome is that answer, so
 *   `mayHaveExecuted` is `false`: re-sending is a new decision, not a retry.
 * - `cancelled`: the caller abandoned the call (an aborted query, a key whose
 *   principal is no longer current, a call on a disposed client
 *   (`client_disposed`), a read or an unsent write whose `timeoutMs` passed
 *   (`timeout`), or an update aborted in flight). A write whose `timeoutMs` passed after its request went out
 *   is `outcome_unknown` (`timeout`) instead.
 *   `mayHaveExecuted` is `false` when nothing was sent, and `true` for an
 *   update aborted after its request may already have been delivered.
 */
export type ReactorErrorKind =
  | "invalid_args"
  | "unauthenticated"
  | "not_delivered"
  | "outcome_unknown"
  | "rejected"
  | "invalid_reply"
  | "canister_err"
  | "cancelled"

type ReactorErrorBase = Error & {
  readonly name: "ReactorError"
  /**
   * Whether the call may have taken effect although the caller cannot tell
   * what it did. `true` is a warning, not a verdict: the IC or the network
   * left the outcome open, so re-sending could run the call twice; read the
   * state back before trying again. `false` means the outcome is known: the
   * call was refused before it ran, or, for `canister_err`, the canister ran
   * it and answered with its decision in `err` (a mutation still invalidates
   * its reads after one, since a canister may change state before returning
   * an `Err`).
   */
  readonly mayHaveExecuted: boolean
  /** The Candid method that was called. */
  readonly method: string
  /** The target canister, as text. */
  readonly canisterId: string
  /**
   * A machine-readable sub-reason within a `kind`, such as
   * `"canister_id_unresolved"` for an unresolved `{ name }` target,
   * `"anonymous_write"` for an update without a signed-in identity,
   * `"retried_write"` for an attempt of a mutation that was not sent because
   * an earlier attempt of the same run may have executed, or
   * `"canister_not_found"` when the IC answered that the canister the request
   * was routed to does not exist (for a call to `aaaaa-aa`, the canister its
   * arguments name, while `canisterId` stays `aaaaa-aa`).
   */
  readonly code?: string
  /** The IC reject code (1 to 6, or whatever the replica sent), when there was one. */
  readonly rejectCode?: number
  /** The HTTP status the replica or a boundary node answered with, when there was one. */
  readonly httpStatus?: number
  /** Which parts of the arguments or the reply failed to encode or decode. */
  readonly issues?: readonly { code: string; path: string; message: string }[]
  /** The error that caused this one, when there is one. */
  readonly cause?: unknown
  /**
   * For a write that got no answer (`outcome_unknown`, or `cancelled` with
   * `mayHaveExecuted: true`): the latest ingress expiry its sends were signed
   * with, in nanoseconds since the epoch, on the IC's clock. Once the IC's
   * time is past it, no send of this write can still start executing (the IC
   * interface specification: the IC neither accepts a call nor moves it from
   * `received` to `processing` past its `ingress_expiry`:
   * https://docs.internetcomputer.org/references/ic-interface-spec/https-interface/).
   * The expiry does not stop a send that started before it, so only for a
   * method that commits without awaiting another canister is a certified
   * read-back of later state that finds nothing final. The host's clock may
   * differ from the IC's: compare with a margin. Absent on every other error.
   * Not enumerable, so `JSON.stringify(error)` still works.
   */
  readonly expiresAt?: bigint
}

/**
 * The error every ic-reactor call rejects with.
 *
 * Narrow on `kind`. For a method whose result has an `Err` arm, `E` is that
 * arm's type, and `err` is typed `E` exactly when `kind` is `"canister_err"`
 * (and `undefined` for every other kind). `E` defaults to `never`, which
 * stands for a method without an `Err` arm: `err` is then always `undefined`.
 *
 * @example
 * ```ts
 * try {
 *   await ledger.icrc1_transfer(args)
 * } catch (e) {
 *   if (isReactorError(e) && e.mayHaveExecuted) {
 *     // Do not re-send: read the balance back first.
 *   }
 * }
 * ```
 */
export type ReactorError<E = never> = [E] extends [never]
  ? ReactorErrorBase & {
      readonly kind: ReactorErrorKind
      readonly err?: undefined
    }
  : ReactorErrorBase &
      (
        | {
            readonly kind: Exclude<ReactorErrorKind, "canister_err">
            readonly err?: undefined
          }
        | { readonly kind: "canister_err"; readonly err: E }
      )

/**
 * Brand on every error this module creates. `Symbol.for` returns the same
 * symbol in every copy of the package, so a guard from one copy recognises an
 * error thrown by another (a version range the package manager cannot dedupe,
 * or a bundler that pre-bundles one importer and not the other), which
 * `instanceof` cannot do.
 */
const BRAND = Symbol.for("ic-reactor.ReactorError")

/**
 * Marks an error as one that is safe to send again. Internal: it is not part
 * of {@link ReactorError}. Shared across copies for the same reason as
 * {@link BRAND}.
 */
const RETRYABLE = Symbol.for("ic-reactor.ReactorError.retryable")

/**
 * The canister object a call was made on, on every error a call made through
 * one rejects with (see {@link fromCanister}). Internal: it is not part of
 * {@link ReactorError}. Shared across copies for the same reason as
 * {@link BRAND}.
 */
const CANISTER = Symbol.for("ic-reactor.ReactorError.canister")

/**
 * Whether `error` is a {@link ReactorError} that a call of `method` on
 * `canister` rejected with. Narrows to `ReactorError<E>`, where `E` is the
 * method's `Err` arm, and whose `method` is `method`: after a check on
 * `kind === "canister_err"`, `err` is typed. For a method without an `Err`
 * arm, `err` is `undefined`. When it is `false`, the error is only not that
 * call's: it keeps every `kind`.
 *
 * The check is made at run time, not only in the types: it is `false` for an
 * error from another method, from another canister object (the one made with
 * `certified: true` is another object, and so is a canister of another
 * client), and from a func reference, so it never narrows an error to the
 * wrong `Err` type. `client.canister()` returns the same object for the same
 * generated module and target, so the canister can be made again where the
 * error is caught.
 *
 * @example
 * ```ts
 * try {
 *   await ledger.icrc1_transfer(arg)
 * } catch (error) {
 *   if (isReactorError(error, ledger, "icrc1_transfer") && error.kind === "canister_err") {
 *     error.err // the ledger's TransferError
 *   }
 * }
 * ```
 */
export function isReactorError<A, M extends keyof A & string>(
  error: unknown,
  canister: Canister<A>,
  method: M
): error is ReactorError<ErrorOf<A, M>> & { readonly method: M }
/**
 * Whether `error` is a {@link ReactorError}, including one created by another
 * copy of this package. Narrows to `ReactorError<unknown>`: after a check on
 * `kind === "canister_err"`, `err` is `unknown`. It can be passed point-free,
 * as in `errors.filter(isReactorError)`: the index and the array an array
 * method passes are not a canister and a method. This signature is listed
 * after the three-argument one so that point-free use infers it.
 */
export function isReactorError(error: unknown): error is ReactorError<unknown>
export function isReactorError(
  error: unknown,
  canister?: unknown,
  method?: unknown
): boolean {
  const own = error as Record<PropertyKey, unknown>
  return (
    typeof error === "object" &&
    error !== null &&
    own[BRAND] === true &&
    // With a canister object or a method name, the error must say it came
    // from exactly that call, and either one alone is never enough. Other
    // extra arguments are not this form's: passed point-free, as in
    // `errors.filter(isReactorError)`, the guard is called with an index and
    // an array, and stays the plain guard.
    (typeof canister === "object" || typeof method === "string"
      ? !!canister && own[CANISTER] === canister && own.method === method
      : true)
  )
}

/**
 * Marks `error`, when it is a {@link ReactorError}, as one a call on
 * `canister` rejected with, for the guard's three-argument form, and returns
 * it. Without a canister (a func reference) nothing is marked. An error
 * already marked keeps its first canister, as it keeps its `method` and
 * `canisterId`.
 */
export const fromCanister = (error: unknown, canister?: object): unknown => {
  if (canister && isReactorError(error) && !(CANISTER in error)) {
    Object.defineProperty(error, CANISTER, { value: canister })
  }
  return error
}

// ---------------------------------------------------------------------------
// Creating errors
// ---------------------------------------------------------------------------

type Issues = NonNullable<ReactorErrorBase["issues"]>

/** Whether a call reads (`query`) or writes (`update`). */
export type CallMode = "query" | "update"

/** Fields shared by every error the client creates itself. */
export interface ReactorErrorFields {
  /** The Candid method that was called. */
  readonly method: string
  /** The target canister as text, or the `$unresolved:<name>` placeholder. */
  readonly canisterId: string
  /**
   * A short, readable reason. It is appended to
   * `[ic-reactor] <method> on <canisterId>: ` to form `message`. Each kind has
   * a default.
   */
  readonly reason?: string
  /** A machine-readable sub-reason: `ReactorError.code`. */
  readonly code?: string
  readonly issues?: Issues
  readonly cause?: unknown
}

interface BuildInit extends ReactorErrorFields {
  readonly kind: ReactorErrorKind
  readonly mayHaveExecuted: boolean
  readonly reason: string
  readonly rejectCode?: number
  readonly httpStatus?: number
  readonly err?: unknown
  readonly retryable?: boolean
}

class ReactorFailure extends Error {
  declare readonly kind: ReactorErrorKind
  declare readonly mayHaveExecuted: boolean
  declare readonly method: string
  declare readonly canisterId: string
  declare readonly code?: string
  declare readonly rejectCode?: number
  declare readonly httpStatus?: number
  declare readonly issues?: Issues
  declare readonly err?: unknown
  declare readonly cause?: unknown
  declare readonly expiresAt?: bigint

  constructor(init: BuildInit) {
    super(`[ic-reactor] ${init.method} on ${init.canisterId}: ${init.reason}`)
    // Absent fields stay absent (no own key), so `"err" in error` and
    // `JSON.stringify` mean what they say.
    const own: Record<string, unknown> = {
      kind: init.kind,
      mayHaveExecuted: init.mayHaveExecuted,
      method: init.method,
      canisterId: init.canisterId,
    }
    for (const key of ["code", "rejectCode", "httpStatus", "issues"]) {
      const value = init[key as keyof BuildInit]
      if (value !== undefined) own[key] = value
    }
    if (init.kind === "canister_err") own.err = init.err
    Object.assign(this, own)
    // Like the platform's own `cause`: present, but not enumerable.
    if (init.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: init.cause,
        writable: true,
        configurable: true,
      })
    }
    Object.defineProperty(this, BRAND, { value: true })
    Object.defineProperty(this, RETRYABLE, { value: init.retryable === true })
  }
}

// Defined on the prototype so the stack header reads `ReactorError: ...`.
Object.defineProperty(ReactorFailure.prototype, "name", {
  value: "ReactorError",
  writable: true,
  configurable: true,
})

/**
 * `error` with `expiresAt`, when it is a write's failure that got no answer
 * (`outcome_unknown`, or `cancelled` with `mayHaveExecuted: true`) and a send
 * of it recorded an ingress expiry. Not enumerable, as `cause` is not: a
 * `bigint` would make `JSON.stringify(error)` throw.
 */
export const withExpiry = (
  error: unknown,
  expiresAt: bigint | undefined
): unknown => {
  if (
    expiresAt !== undefined &&
    isReactorError(error) &&
    error.mayHaveExecuted &&
    (error.kind === "outcome_unknown" || error.kind === "cancelled")
  ) {
    Object.defineProperty(error, "expiresAt", {
      value: expiresAt,
      configurable: true,
    })
  }
  return error
}

const build = <E = never>(init: BuildInit): ReactorError<E> =>
  new ReactorFailure(init) as unknown as ReactorError<E>

const DEFAULT_REASON = {
  invalid_args: "the arguments could not be encoded",
  unauthenticated: "an update needs a signed-in identity",
  cancelled: "the call was cancelled",
  invalid_reply: "the reply did not decode as the method's result",
  canister_err: "the canister returned an Err",
} as const

/**
 * Creates a {@link ReactorError} for a failure the client detects itself,
 * where there is no agent error to classify.
 *
 * `mayHaveExecuted` is derived, never passed in: `invalid_args`,
 * `unauthenticated`, `cancelled` and `canister_err` always say `false` (the
 * client refuses before sending, or the canister answered with a decision),
 * and `invalid_reply` needs the call `mode` because a write whose reply cannot
 * be read has still run, and a read has not.
 *
 * Errors made here are never retryable.
 */
export function createReactorError(
  kind: "invalid_args" | "unauthenticated" | "cancelled",
  fields: ReactorErrorFields
): ReactorError
export function createReactorError(
  kind: "invalid_reply",
  fields: ReactorErrorFields & { readonly mode: CallMode }
): ReactorError
export function createReactorError<E>(
  kind: "canister_err",
  fields: ReactorErrorFields & { readonly err: E }
): ReactorError<E>
export function createReactorError(
  kind: keyof typeof DEFAULT_REASON,
  fields: ReactorErrorFields & {
    readonly mode?: CallMode
    readonly err?: unknown
  }
): ReactorError<unknown> {
  const { mode, err, reason, ...rest } = fields
  return build({
    ...rest,
    kind,
    reason: reason ?? DEFAULT_REASON[kind],
    mayHaveExecuted: kind === "invalid_reply" && mode === "update",
    err,
  })
}

/**
 * The error of a call whose `timeoutMs` passed (code `"timeout"`). `sent` is
 * whether a write (an update or a oneway, or an update read with
 * `{ update: "idempotent" }`) may have been delivered: an attempt of it was
 * out. Then `outcome_unknown` with `mayHaveExecuted: true`, as when the
 * polling bound passes. Otherwise `cancelled`, with nothing executed: nothing
 * was out, or the call was a plain read. A re-send of a write
 * `client.resendOf()` offered that times out before it goes out keeps the
 * unknown outcome all the same ({@link resendDidNotRun}).
 */
export const timedOutError = (
  where: { readonly method: string; readonly canisterId: string },
  sent: boolean
): ReactorError =>
  build({
    ...where,
    kind: sent ? "outcome_unknown" : "cancelled",
    mayHaveExecuted: sent,
    code: "timeout",
    reason: `timeoutMs passed${sent ? " with no answer; the write may have executed" : ""}`,
  })

/**
 * The error of a write that was refused, and may have run all the same: its
 * request was refused before with no proof that the IC did not take it (the
 * call path's own re-sends, `run` in `call.ts`), or it re-sends an earlier one.
 * The second is a re-send of a write `client.resendOf()` offered that did not
 * run: refused before it went out (`caller_changed`, `target_changed`,
 * `arg_changed`, `client_disposed`, a `timeout` before it went out, and any
 * other refusal before sending), or turned away (an HTTP 4xx, reject code 1
 * to 3). `failure`, what the re-send itself rejected with, proves only that
 * the re-send did not run. The write it re-sends may have run all the same,
 * so its outcome stays unknown: `outcome_unknown` with `mayHaveExecuted:
 * true`, `failure`'s `method`, `canisterId`, `code`, `rejectCode`,
 * `httpStatus` and `issues` (the call that was refused), `failure` itself as
 * the `cause` (its message says why the re-send did not run), and
 * `expiresAt`, the latest of the write's sends. A re-send that ran is
 * answered by the canister (`canister_err`, such as a ledger's `Duplicate`),
 * and one that may have run says so itself: neither comes here.
 */
export const resendDidNotRun = (
  failure: ReactorError | ReactorError<unknown>,
  expiresAt: bigint | undefined
): ReactorError =>
  withExpiry(
    // The spread takes `failure`'s own enumerable fields (method, canisterId,
    // code, rejectCode, httpStatus, issues); its kind and verdict are replaced.
    build({
      ...failure,
      kind: "outcome_unknown",
      mayHaveExecuted: true,
      reason: "the re-send did not run; the write may have executed",
      cause: failure,
    }),
    expiresAt
  ) as ReactorError

/**
 * The error of an attempt of a mutation that is not sent because an earlier
 * attempt of the same run may have executed (code `"retried_write"`): the
 * attempt a `retry` on the mutation asks for, which would go out as a new
 * request and run the write a second time. `earlier`, what that attempt
 * rejected with, is the `cause`. The write's outcome is as open as that
 * attempt left it: `outcome_unknown` with `mayHaveExecuted: true`, and
 * `expiresAt`, the latest of the write's sends. It is marked with the
 * canister `earlier` is marked with ({@link fromCanister}), if any: the error
 * is that write's, also when the attempt it holds back is a call on another
 * canister object, which a `mutationFn` of the app's own makes that writes
 * through the options of two.
 */
export const retriedWriteError = (
  where: { readonly method: string; readonly canisterId: string },
  earlier: unknown,
  expiresAt: bigint | undefined
): ReactorError =>
  fromCanister(
    withExpiry(
      build({
        ...where,
        kind: "outcome_unknown",
        mayHaveExecuted: true,
        code: "retried_write",
        reason:
          "an earlier attempt of this write may have executed; it was not sent again",
        cause: earlier,
      }),
      expiresAt
    ),
    (earlier as { readonly [CANISTER]?: object })[CANISTER]
  ) as ReactorError

/**
 * Creates the `invalid_reply` error for a reply that did not decode as the
 * method's result type: `mayHaveExecuted` is `true` on an update (the canister
 * ran it, and only the answer is unreadable) and `false` on a query.
 */
export function invalidReplyError(
  context: Pick<ErrorContext, "method" | "canisterId" | "mode">,
  details: Pick<ReactorErrorFields, "reason" | "issues" | "cause"> = {}
): ReactorError {
  return createReactorError("invalid_reply", {
    method: context.method,
    canisterId: context.canisterId,
    mode: context.mode,
    ...details,
  })
}

// ---------------------------------------------------------------------------
// Classifying what the agent (@icp-sdk/core 6) throws. Read structurally:
// `kind`, `code.name`, `code.rejectCode`, `code.status`; never `instanceof`, so
// an error from another copy of the agent classifies the same way.
// ---------------------------------------------------------------------------

interface ErrorContextBase {
  readonly method: string
  /** The target canister, as text. `aaaaa-aa` is the management canister. */
  readonly canisterId: string
  /**
   * The signal the call ran under. If it has aborted, the caller is gone and
   * the failure is `cancelled`, whatever the agent reported.
   */
  readonly signal?: AbortSignal
}

/**
 * What the classifier needs to know about the call that failed.
 *
 * An update must say whether the replica may already have accepted the request
 * (`accepted`). It is required there, not defaulted, because the unsafe
 * reading is the one a caller gets by forgetting it: an HTTP refusal that
 * arrives after the update is in the IC would read as "never delivered, safe
 * to re-send", and the call would run twice.
 */
export type ErrorContext = ErrorContextBase &
  (
    | {
        readonly mode: "query"
        /** Ignored: a query has no accepted state. */
        readonly accepted?: boolean
      }
    | {
        readonly mode: "update"
        /**
         * Whether the request may already be in the IC. Pass `false` only when
         * you know it is not: no attempt of this call got past the replica's
         * front door. Pass `true`:
         *
         * - once the agent's `onPollingStarted` has fired (the replica answered
         *   202). From then on an HTTP error, such as a 429 from a rate-limited
         *   `read_state` or an expired delegation, says nothing about the
         *   update, so it classifies as `outcome_unknown`, not as `not_delivered`.
         * - when the agent has re-sent this request itself after a failure that
         *   could have followed a delivery, a fetch exception or a 5xx. The
         *   agent keeps only the status of its last attempt, so a 429 that ends
         *   such a sequence proves nothing about the first one. The simplest way
         *   to keep the history out of the picture is to build the agent that
         *   sends updates with `retryTimes: 0` and let {@link retryUpdate} do
         *   the re-sending, which it only does when it is safe.
         *
         * Anything other than an explicit `false` is read as `true`, so an
         * untyped caller that leaves it out gets the safe answer.
         */
        readonly accepted: boolean
        /**
         * Whether the call re-sends a write that `resendOf()` offered, whose
         * earlier attempt may have run. A signer that does not sign the
         * re-send leaves that write's outcome unknown.
         */
        readonly again?: boolean
      }
  )

// Which reject codes prove that an update call changed nothing.
//
// Per the IC interface specification (docs/references/ic-interface-spec.md in
// dfinity/portal, section "Reject codes" and the rules of "Abstract behavior"):
//
// - SYS_FATAL (1) and SYS_TRANSIENT (2) reach an ingress call only from
//   "Request rejection" ("The IC may reject a received message for internal
//   reasons ... Code = SYS_FATAL or Code = SYS_TRANSIENT"), before the request
//   is processed, and SYS_TRANSIENT also from "Calls to frozen canisters are
//   rejected", which happens before a call context is created. No canister
//   code runs. Exception: a pending `stop_canister` on the management canister
//   "may be rejected by the system at any time (the canister stays stopping in
//   this case)" with SYS_TRANSIENT, after its effect, so calls to aaaaa-aa
//   are not given this guarantee.
// - DESTINATION_INVALID (3): "Invalid destination (e.g. canister/account does
//   not exist)": there was nothing to run.
// - CANISTER_REJECT (4) is "always" what `ic0.msg_reject` produces ("the
//   canister cannot freely specify the reject code"); the execution that
//   rejects returns normally, and "If message execution returns ..., the
//   state is updated". So the canister's changes stand.
// - CANISTER_ERROR (5) covers a trap, whose "state mutation is discarded"
//   only for the trapping execution: executions of the same call before an
//   inter-canister await were already committed. It also covers call-context
//   starvation, where "the state changes are persisted even when the IC is
//   set to synthesize a CANISTER_ERROR reject". It can also mean the canister
//   was stopped and never ran, but a client cannot tell which.
// - SYS_UNKNOWN (6) "is only applicable to inter-canister calls that used
//   ic0.call_with_best_effort_response"; seen on an ingress call it proves
//   nothing, so it counts as unknown.
//
// So: 1, 2, 3 are no effect (2 alone is also safe to re-send); 4, 5, 6 and any
// code not listed may have executed.
const SYS_FATAL = 1
const SYS_TRANSIENT = 2
const DESTINATION_INVALID = 3

const REJECT_NAMES: Readonly<Record<number, string>> = {
  1: "SYS_FATAL",
  2: "SYS_TRANSIENT",
  3: "DESTINATION_INVALID",
  4: "CANISTER_REJECT",
  5: "CANISTER_ERROR",
  6: "SYS_UNKNOWN",
}

/**
 * Agent error codes thrown while the agent builds, encodes or signs a request,
 * before it calls `fetch` (read in `@icp-sdk/core` 6.1: `cbor.js`, `der.js`,
 * `agent/http/index.js`, `polling/index.js`, `actor.js`). Nothing of that
 * request left the process, and the same input fails the same way again, so
 * none of them is worth a retry.
 */
const PRE_SEND_CODES: ReadonlySet<string> = new Set([
  "CborEncodeErrorCode",
  "DerEncodeErrorCode",
  "IdentityInvalidErrorCode",
  "MissingFetchErrorCode",
  "CreateHttpAgentErrorCode",
  "MissingCanisterIdErrorCode",
  "InvalidReadStateRequestErrorCode",
])

/** The errors {@link notSigned} made, which {@link classifyError} unwraps. */
const unsigned = new WeakSet<object>()

/**
 * What a failure of an identity's `transformRequest` is thrown to the agent
 * as (see `agentFor`): a user who declines a passkey or hardware-wallet
 * prompt, a signer that is gone. {@link classifyError} reads it as a request
 * that was not signed, whatever the signer's error (its `cause`) says, and
 * makes that error the result's `cause`.
 */
export const notSigned = (cause: unknown): Error => {
  const error = Object.assign(new Error("the signer did not sign"), { cause })
  unsigned.add(error)
  return error
}

/**
 * The signer's error, when `error` is a {@link notSigned} failure or wraps
 * one: the agent throws a failure from inside its own error handling (a
 * query's `read_state` for the subnet's keys) as
 * `UnknownError(UnexpectedErrorCode(error))`.
 */
function signerError(
  error: unknown,
  depth = 0
): { cause: unknown } | undefined {
  if (depth > 3) return undefined
  const record = asRecord(error)
  if (unsigned.has(record)) return { cause: record.cause }
  return signerError(asRecord(record.code).error, depth + 1)
}

/**
 * `ReactorError.code` when the IC answers that the canister a request was
 * addressed to does not exist.
 */
const CANISTER_NOT_FOUND = "canister_not_found"

/**
 * The error line of the body a boundary node answers with HTTP 400 for a
 * canister id outside every subnet's range (the HTTP gateway of a local
 * network answers the same): `error: canister_not_found`, then a `details:`
 * line. The cause token is the gateway's machine-readable marker; the details
 * line is free text and is not read. With the `m` flag, `$` also matches
 * before a `\r`, so a CRLF body reads the same.
 */
const CANISTER_NOT_FOUND_BODY = /^error:[ \t]*canister_not_found[ \t]*$/m

/**
 * The IC error code (`CanisterNotFound`) a replica puts on a reject 3 for a
 * canister id inside its subnet's range that holds no canister. Mainnet
 * answers a query and an update that way, and so does the fake replica of
 * `@ic-reactor/core/testing`.
 */
const IC_CANISTER_NOT_FOUND = "IC0301"

/** The longest detail text a ReactorError's `message` carries. */
const MAX_DETAIL = 160

/**
 * What the classifier reads off whatever was thrown. Every field comes from a
 * property read, so a plain object of the same shape reads the same as the
 * agent's own classes.
 */
interface Shape {
  /** The agent's `ErrorKindEnum` value, such as `"Reject"` or `"Transport"`. */
  readonly kind: string | undefined
  /** The `name` of the agent's `ErrorCode`, such as `"HttpErrorCode"`. */
  readonly codeName: string | undefined
  readonly rejectCode: number | undefined
  /** The IC error code of a reject, such as `"IC0301"`. */
  readonly rejectErrorCode: string | undefined
  readonly httpStatus: number | undefined
  /** The body of an HTTP refusal, unshortened. */
  readonly bodyText: string | undefined
  /** Short human text from the error: a reject message, an HTTP body, ... */
  readonly detail: string
  readonly statusText: string
}

/** `value` when it is an object, so its fields can be read; `{}` otherwise. */
export const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined

/**
 * The reject code of a `RejectError`. The agent nests it (the error's `code` is
 * a `...RejectErrorCode` carrying `rejectCode`); the flat position is read too,
 * so a hand-built or future-shaped error still classifies.
 */
function readRejectCode(error: Record<string, unknown>): number | undefined {
  const flat = error.rejectCode
  if (typeof flat === "number") return flat
  const nested = asRecord(error.code).rejectCode
  return typeof nested === "number" ? nested : undefined
}

/**
 * The HTTP status of a `ProtocolError` whose `code` is an `HttpErrorCode`.
 * Recognised by the code's `name` and `status`, not with `instanceof`, so an
 * error from another copy of `@icp-sdk/core` classifies the same way. A
 * `status` on any other code says nothing about an HTTP answer and is ignored.
 */
export function readHttpStatus(error: unknown): number | undefined {
  const code = asRecord(asRecord(error).code)
  return code.name === "HttpErrorCode" && typeof code.status === "number"
    ? code.status
    : undefined
}

/**
 * One line of at most {@link MAX_DETAIL} characters. The agent's own messages
 * run to many lines (headers, the request context, an HTTP body), which would
 * bury what a person reading a toast or a log needs.
 */
function condense(text: string | undefined): string {
  if (text === undefined) return ""
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line
}

function messageOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : asString(asRecord(value).message)
}

function readShape(error: unknown): Shape {
  const record = asRecord(error)
  const code = asRecord(record.code)
  const codeName = asString(code.name)
  const rejectCode = readRejectCode(record)
  const httpStatus = readHttpStatus(record)
  // The text that says the most, per code. An HTTP refusal's body names the
  // problem; a reject carries the canister's or the IC's message; a transport
  // failure wraps the fetch error. Anything else falls back to the error's
  // own message, which a non-agent error keeps short.
  const detail =
    asString(code.rejectMessage) ??
    asString(code.bodyText) ??
    (codeName === "HttpFetchErrorCode" ? messageOf(code.error) : undefined) ??
    asString(code.message) ??
    messageOf(error)
  return {
    kind: asString(record.kind),
    codeName,
    rejectCode,
    // Flat first, like the reject code, so a hand-built error reads the same.
    rejectErrorCode:
      asString(record.rejectErrorCode) ?? asString(code.rejectErrorCode),
    httpStatus,
    bodyText: asString(code.bodyText),
    detail: condense(detail),
    statusText: condense(asString(code.statusText)),
  }
}

/**
 * Whether the answer says that the canister the request was addressed to does
 * not exist: an HTTP 400 whose body's error line is `canister_not_found`, or
 * a reject 3 carrying the IC error code `IC0301`. Read from the shape only, so
 * any other 400 or reject 3 says nothing of the kind.
 */
const saysCanisterNotFound = (shape: Shape): boolean =>
  shape.httpStatus === 400
    ? CANISTER_NOT_FOUND_BODY.test(shape.bodyText ?? "")
    : shape.rejectCode === DESTINATION_INVALID &&
      shape.rejectErrorCode === IC_CANISTER_NOT_FOUND

/** Whether `error`, or what it wraps, is an abort. */
function isAbort(error: unknown, depth = 0): boolean {
  if (depth > 3) return false
  const record = asRecord(error)
  if (record.name === "AbortError") return true
  // The agent wraps a fetch failure, abort included, as
  // `TransportError(HttpFetchErrorCode(error))`.
  return isAbort(asRecord(record.code).error, depth + 1)
}

const withDetail = (lead: string, detail: string): string =>
  detail === "" ? lead : `${lead}: ${detail}`

/**
 * Classifies a failure from the agent (or anything thrown around it) into a
 * {@link ReactorError}, following one table. `mayHaveExecuted` is `true`
 * exactly when the failure leaves open that the canister ran the call.
 *
 * | Failure | kind (update / query) | mayHaveExecuted (update / query) |
 * | --- | --- | --- |
 * | already a ReactorError | unchanged | unchanged |
 * | `AbortError`, or the signal aborted | `cancelled` | true / false |
 * | reject 1 or 3 | `rejected` | false / false |
 * | reject 2 | `not_delivered`, retryable | false / false |
 * | reject 1, 2 or 3 from `aaaaa-aa` | `rejected` | true / false |
 * | reject 4 or 5 | `rejected` | true / false |
 * | reject 6, an unknown code, HTTP 408 or 5xx, a network failure, a polling timeout, a `Trust` failure | `outcome_unknown` / `not_delivered`, retryable for a query | true / false |
 * | HTTP 429 | `not_delivered`, retryable | false / false |
 * | `IngressExpiryInvalid` | `not_delivered`, retryable for a query | false / false |
 * | any other HTTP 4xx | `not_delivered` | false / false |
 * | a request that could not be built or signed (CBOR or DER encoding, an invalid identity, no `fetch`, no canister id) | `not_delivered` | false / false |
 * | the signer did not sign a request (a declined prompt: {@link notSigned}) | `not_delivered` | false / false |
 *
 * The table is of one attempt. An update refused with HTTP 429, or with a
 * reject 2 that no certificate holds, is sent again as the same request, and
 * the call that ends with no answer after that rejects `outcome_unknown`
 * ({@link resendDidNotRun}): the refusal is one node's word.
 *
 * A canister that does not exist also sets `code: "canister_not_found"`, and
 * changes nothing else. The IC says it in one of two ways. For a canister id
 * outside every subnet's range, a boundary node answers HTTP 400 with a body
 * whose error line is `canister_not_found` (a row of "any other HTTP 4xx").
 * For an id inside a subnet's range that holds no canister, the replica
 * rejects with code 3 and the IC error code `IC0301`: mainnet does, for a
 * query and an update, and so does the fake replica of
 * `@ic-reactor/core/testing` (a row of "reject 1 or 3", or of the `aaaaa-aa`
 * row for a call to the management canister). No other 400 and no other
 * reject gets the code. The code names the canister the request was routed
 * to: for `aaaaa-aa`, the one its arguments name. It stays on an update that
 * may already be in the IC, whose 400 reads as `outcome_unknown` like any
 * other, and is never set on `cancelled`.
 *
 * For a query nothing that matters executes, so every doubt is `not_delivered`
 * and `mayHaveExecuted` is `false`. The HTTP rows, and `IngressExpiryInvalid`,
 * hold for an update only when `context.accepted` is `false`, and so do the
 * rows of a request that could not be built or signed. Once the request
 * may be in the IC (see {@link ErrorContext}), they all read as
 * `outcome_unknown` with `mayHaveExecuted: true`, because a refusal that comes
 * later says nothing about the call.
 *
 * `IngressExpiryInvalid` is a replica refusing a request for its ingress
 * expiry, which an agent takes from the host's clock: that clock is minutes
 * off. A replica checks the expiry of every call, and of a query or a
 * `read_state` whose sender is not anonymous. The agent answers the first
 * such refusal by reading the IC's time, and signs by it from then on; after
 * a later one the call path has it read the time again. So a read asked
 * again is answered: it is retryable. A write is not. One signed again while
 * the request that was refused can still become valid (an expiry too far
 * ahead is valid later) would be two requests for one intent.
 *
 * An anonymous read is never refused that way. With the agent's time minutes
 * off, it fails the agent's own check of the answer: a query's answer signed
 * more than five minutes before the agent's time, or a certificate more than
 * five minutes from it. Those classify as a doubt (the row of a `Trust`
 * failure), which is retryable for a read, and the call path has the agent
 * read the time after them as well (`resync` in `call.ts`).
 *
 * An abort during an update is `cancelled` with `mayHaveExecuted: true`: the
 * request may already have been delivered. Use
 * `createReactorError("cancelled", ...)` for a refusal before anything was
 * sent, which says `false`.
 *
 * An error that is already a ReactorError comes back as the same object, so
 * it may carry an `err` that the return type does not promise.
 *
 * The thrown error becomes the result's `cause` (for a signer that did not
 * sign, the signer's own error), and the result's `message`
 * is one short line (`[ic-reactor] <method> on <canisterId>: <reason>`): a
 * missing canister arrives from the agent as an HTTP 400 whose own message
 * runs to thousands of characters.
 */
export function classifyError(
  error: unknown,
  context: ErrorContext
): ReactorError {
  if (isReactorError(error)) return error as unknown as ReactorError
  const { method, canisterId } = context
  const update = context.mode === "update"
  // Fail closed: only an explicit `false` says the request never got in.
  const mayBeAccepted = update && context.accepted !== false
  const shape = readShape(error)
  const { rejectCode, httpStatus } = shape
  const signer = signerError(error)
  const thrown = signer === undefined ? error : signer.cause

  const make = (
    kind: ReactorErrorKind,
    mayHaveExecuted: boolean,
    reason: string,
    retryable = false,
    code?: string
  ): ReactorError =>
    build({
      kind,
      mayHaveExecuted,
      reason,
      retryable,
      code,
      method,
      canisterId,
      rejectCode,
      httpStatus,
      cause: thrown,
    })

  if (context.signal?.aborted || isAbort(thrown)) {
    return make("cancelled", update, DEFAULT_REASON.cancelled)
  }

  // Before anything else the agent wrapped it in: what the signer threw says
  // nothing about the call. Only a poll of an update the IC may already hold
  // leaves the outcome open, and a re-send of an offered write, whose earlier
  // attempt may have run (as a re-send that times out does). A read's
  // signature is asked for again by any retry, so a read is not retried.
  if (signer !== undefined) {
    const unknown =
      mayBeAccepted || (context.mode === "update" && context.again === true)
    const reason = mayBeAccepted
      ? "the call was sent, but the signer did not sign a request for its answer"
      : `the signer did not sign the request${update ? ", so it was not sent" : ""}`
    return make(
      unknown ? "outcome_unknown" : "not_delivered",
      unknown,
      withDetail(reason, condense(messageOf(thrown)))
    )
  }

  // An agent error has a `kind`. One without (a bug, or some other agent) is
  // classified the same way but never retried: nothing says another attempt
  // would end differently.
  const agentShaped =
    shape.kind !== undefined ||
    rejectCode !== undefined ||
    httpStatus !== undefined

  // A query executes nothing that matters, so every doubt is "not delivered".
  const doubt = (reason: string): ReactorError =>
    update
      ? make("outcome_unknown", true, reason)
      : make("not_delivered", false, reason, agentShaped)

  if (shape.kind === "Reject" || rejectCode !== undefined) {
    const name = rejectCode === undefined ? undefined : REJECT_NAMES[rejectCode]
    const reason = withDetail(
      `the IC rejected the call${
        rejectCode === undefined
          ? ""
          : ` with code ${rejectCode}${name === undefined ? "" : ` (${name})`}`
      }`,
      shape.detail
    )
    // aaaaa-aa is exempt from the "no canister code ran" reading of 1, 2 and 3.
    const noCodeRan = canisterId !== MANAGEMENT_CANISTER
    if (rejectCode === SYS_TRANSIENT && noCodeRan) {
      return make("not_delivered", false, reason, true)
    }
    if (
      rejectCode === SYS_TRANSIENT ||
      rejectCode === SYS_FATAL ||
      rejectCode === DESTINATION_INVALID
    ) {
      const code = saysCanisterNotFound(shape) ? CANISTER_NOT_FOUND : undefined
      return make("rejected", !noCodeRan && update, reason, false, code)
    }
    if (rejectCode === 4 || rejectCode === 5) {
      return make("rejected", update, reason)
    }
    // 6, a code outside 1 to 6, or a rejection whose code cannot be read.
    return doubt(reason)
  }

  if (shape.codeName !== undefined && PRE_SEND_CODES.has(shape.codeName)) {
    const reason = withDetail(
      "the request could not be built or signed, so it was not sent",
      shape.detail
    )
    // A request that could not be built says nothing about one sent before
    // it: for an update the replica may already hold (a poll that could not
    // be encoded), the call's outcome is still unknown.
    return mayBeAccepted
      ? make("outcome_unknown", true, reason)
      : make("not_delivered", false, reason)
  }

  if (shape.codeName === "IngressExpiryInvalidErrorCode") {
    const reason = withDetail(
      "the replica refused the request's ingress expiry",
      shape.detail
    )
    // Retryable for a read only: see the table's note on this refusal.
    return mayBeAccepted
      ? make("outcome_unknown", true, reason)
      : make("not_delivered", false, reason, !update)
  }

  if (httpStatus !== undefined) {
    const reason = withDetail(
      `the replica answered HTTP ${httpStatus}${
        shape.statusText === "" ? "" : ` ${shape.statusText}`
      }`,
      shape.detail
    )
    // A 429 or a 4xx is the replica or a boundary node refusing the request
    // itself (rate limit, bad signature, expired delegation, no such
    // canister): the canister never saw it. 408 is the exception, a timeout
    // after the request may have been passed on. 5xx may follow a delivery.
    const refused = httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408
    if (!refused) return doubt(reason)
    // The code says what the answer said; `kind` still says what it proves.
    const code = saysCanisterNotFound(shape) ? CANISTER_NOT_FOUND : undefined
    if (mayBeAccepted) return make("outcome_unknown", true, reason, false, code)
    return make("not_delivered", false, reason, httpStatus === 429, code)
  }

  // Transport, Protocol, Trust, External, Limit, Unknown, a polling timeout,
  // and anything that is not an agent error at all.
  const lead =
    shape.kind === "Transport"
      ? "could not reach the replica"
      : shape.kind === "Trust"
        ? "the replica's answer could not be verified"
        : "the call failed"
  return doubt(withDetail(lead, shape.detail || "unknown error"))
}

// ---------------------------------------------------------------------------
// Retry
// ---------------------------------------------------------------------------

/**
 * Whether the classifier marked `error` as safe to send again: a
 * `not_delivered` that another attempt can change. {@link retryQuery} and
 * {@link retryUpdate} add their own limits; a direct read re-sends on this
 * alone, at most twice.
 *
 * It narrows `error` to a {@link ReactorError} when it returns `true`. Its
 * `false` says nothing about the type, though TypeScript reads it as "not a
 * `ReactorError`", so call it on an `unknown`, as both callers do.
 */
export const isRetryable = (error: unknown): error is ReactorError =>
  isReactorError(error) &&
  error.kind === "not_delivered" &&
  (error as unknown as Record<symbol, unknown>)[RETRYABLE] === true

/**
 * How long to wait before each re-send of an update: 300 ms, then 600 ms.
 * Its length is the most re-sends one call gets.
 */
export const UPDATE_RESEND_DELAYS_MS: readonly [300, 600] = [300, 600]

/**
 * Whether an update may be sent again: after a failure that says the first
 * attempt was never accepted, and only two do: a SysTransient reject (code 2,
 * from anything but the management canister) and an HTTP 429. Any other
 * failure, a network error included, may have come after the replica accepted
 * the call.
 *
 * Unless the reject is certified, that is the word of the one node that
 * answered, not a proof. So the call path sends the same signed request again
 * (`call.ts`): the same request id, which the IC runs at most once. A new
 * request would have a new id, and the IC would run both.
 *
 * What a 429 says holds for one attempt. The agent can re-send a request on its
 * own (`retryTimes`, three by default), and it reports only the status of the
 * last attempt, so a 429 that follows a fetch failure or a 5xx may hide an
 * earlier delivery. The client must therefore either build the agent that sends
 * updates with `retryTimes: 0`, or classify with `accepted: true` when an
 * earlier attempt may have been delivered; see {@link ErrorContext}.
 *
 * `resendsSoFar` is how many times this call has been re-sent already; the
 * answer is `false` once it reaches the length of
 * {@link UPDATE_RESEND_DELAYS_MS}.
 */
export function retryUpdate(error: unknown, resendsSoFar: number): boolean {
  if (resendsSoFar >= UPDATE_RESEND_DELAYS_MS.length) return false
  // A retryable error is a `not_delivered`, whose `mayHaveExecuted` is always
  // `false`, so that needs no check of its own here.
  return (
    isRetryable(error) &&
    (error.rejectCode === SYS_TRANSIENT || error.httpStatus === 429)
  )
}

/**
 * A TanStack Query `retry` for a query: at most 3 retries, and only of a
 * failure the classifier marked as safe to try again (a `not_delivered` that a
 * later attempt can change). Never on a server: TanStack defaults to no
 * retries there, and supplying a predicate would override that and add the
 * 1s/2s/4s backoff to a request that used to fail fast.
 *
 * `failureCount` is how many failures there have been before this one, as
 * TanStack passes it (0 after the first failure).
 */
export function retryQuery(failureCount: number, error: unknown): boolean {
  if (isServer()) return false
  return failureCount < 3 && isRetryable(error)
}

/**
 * The default `retry` of a client's `QueryClient`. A client's own reads set
 * `retry` themselves, so this default reaches only the other queries on that
 * `QueryClient`, such as an app's REST queries. A `ReactorError` is retried as
 * {@link retryQuery} says; any other error as TanStack Query retries it by
 * default: up to 3 times in a browser, never on a server (#903).
 */
export function retryDefault(failureCount: number, error: unknown): boolean {
  if (isReactorError(error)) return retryQuery(failureCount, error)
  return !isServer() && failureCount < 3
}
