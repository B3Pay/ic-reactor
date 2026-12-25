/**
 * `createTestClient` from `@ic-reactor/core/testing`: a real client over a
 * fake replica, with canisters written as functions of domain values and a
 * sign-in the test controls.
 *
 * Every test here runs in Node, where `createClient` never builds its auth
 * (there is no page to sign in on). The test client has to work there anyway,
 * so a sign-in, a sign-out and a switch of account are all exercised without a
 * browser. The canisters are the generated fixtures: the ICRC-1 ledger for
 * domain values and `Ok`/`Err` replies, the shapes service for the reply
 * collapse, and the management canister for effective-canister-id routing.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { c, principal, type WithMode } from "@meantjs/schema"
import { Ed25519KeyIdentity } from "@icp-sdk/core/identity"
import { internalsOf } from "../src/client.js"
import { isReactorError, type CallEvent } from "../src/index.js"
import { createTestClient, type TestHandlers } from "../src/testing/index.js"
import {
  ANONYMOUS,
  LEDGER,
  MANAGEMENT,
  SHAPES,
  sleep,
} from "./canister-helpers.js"
import { onPage } from "./client-helpers.js"
import { stubProcessEnv } from "./network-helpers.js"
import * as icrc1 from "./fixtures/icrc1.js"
import * as management from "./fixtures/management.js"
import * as shapes from "./fixtures/shapes.js"

/** Seeds 1 and 2: the same principals in every run, on every machine. */
const SEED_1 = "psith-oknjz-x73tv-7x3p4-a2sji-7o6lo-g2754-yfgfl-3vlqe-irrrt-4ae"
const SEED_2 = "xledz-fktfc-4ywwn-gai5u-ieqce-5x4qc-7lpel-o4ubn-ucngz-7lrzo-5ae"

type Options = NonNullable<Parameters<typeof createTestClient>[0]>
type Test = ReturnType<typeof createTestClient>

const made: Test[] = []

/** A test client that is disposed when the test ends. */
function setup(options?: Options) {
  const test = createTestClient(options)
  made.push(test)
  return test
}

afterEach(() => {
  for (const test of made.splice(0)) test.client.dispose()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** The shapes canister, called through a test client that mocks it. */
function withShapes(handlers: TestHandlers<shapes.Actor>, options?: Options) {
  const test = setup(options)
  test.mock<shapes.Actor>(shapes.actor, SHAPES, handlers)
  return {
    ...test,
    canister: test.client.canister<shapes.Actor>(shapes.actor, { id: SHAPES }),
  }
}

/** The canister requests (queries and calls) the fake saw. */
const canisterRequests = (test: Pick<Test, "requests">) =>
  test.requests.filter(
    (request) => request.endpoint === "query" || request.endpoint === "call"
  )

describe("who a handler is told called", () => {
  it("is the principal that is signed in, by default the identity of seed 1", async () => {
    const { canister, auth } = withShapes({
      who: ({ caller }) => caller,
      address: (seed, { caller }) => `${seed}:${caller}`,
    })

    // A query and an update, both signed by the signed-in principal.
    await expect(canister.who()).resolves.toBe(SEED_1)
    await expect(canister.address("x")).resolves.toBe(`x:${SEED_1}`)
    expect(auth.getPrincipal()?.toText()).toBe(SEED_1)
  })

  it("is the other principal after a switch of account, in Node", async () => {
    // Node is a server to `createClient`: with no page, it never builds an
    // auth. If the test client lost that difference, the switch would change
    // nothing the canister could see.
    expect(typeof window).toBe("undefined")
    const { canister, client, auth } = withShapes({
      who: ({ caller }) => caller,
      address: (seed, { caller }) => `${seed}:${caller}`,
    })
    await expect(canister.who()).resolves.toBe(SEED_1)

    auth.switchTo(2)

    expect(client.caller()).toBe(SEED_2)
    await expect(canister.who()).resolves.toBe(SEED_2)
    await expect(canister.address("y")).resolves.toBe(`y:${SEED_2}`)
  })

  it("is the principal that signed the request, even when the account is switched while the call is in flight", async () => {
    // The request carries its sender, and the fake verifies it. A handler that
    // were told whoever is signed in when it runs would see the account that
    // was switched to after the call went out. The switch is made after 0, 1,
    // 2 ... microtasks of a call that is already on its way, until it has
    // landed between the signing and the handler a few times, whatever the
    // number of microtasks that takes: past that window the handler has
    // already run, and each call is a full signed and certified one, so a
    // longer sweep would only cost time that grows with the load on the
    // machine.
    const told: string[] = []
    const live: string[] = []
    const { canister, auth, client, requests } = withShapes({
      who: ({ caller }) => {
        told.push(caller)
        live.push(client.caller())
        return caller
      },
      address: (seed, { caller }) => {
        told.push(caller)
        live.push(client.caller())
        return seed
      },
    })

    const SWEEP_LIMIT = 40
    const LANDINGS_WANTED = 3
    const landings: number[] = []
    for (const send of [
      () => canister.who(),
      () => canister.address("x"),
    ] as const) {
      let landed = 0
      for (
        let microtasks = 0;
        microtasks < SWEEP_LIMIT && landed < LANDINGS_WANTED;
        microtasks += 1
      ) {
        auth.switchTo(1)
        const before = live.length
        const call = send()
        for (let tick = 0; tick < microtasks; tick += 1) {
          await Promise.resolve()
        }
        auth.switchTo(2)
        // A call whose caller changed before it went out is cancelled: it
        // sent nothing, so it told no handler anything.
        await call.catch(() => undefined)
        // The handler ran, and by then the client was on the other account.
        if (live.length > before && live[live.length - 1] === SEED_2) {
          landed += 1
        }
      }
      landings.push(landed)
    }

    // Every call went out as the account it was made as, and the handler was
    // told that, and not the other account the client is on by then.
    expect(told).toEqual(canisterRequests({ requests }).map((r) => r.caller))
    expect(told.length).toBeGreaterThan(0)
    expect(told.every((caller) => caller === SEED_1)).toBe(true)
    // The sweep reached the moment the test is about, for the query and for
    // the update: a call signed by one principal, run after the client had
    // moved on to the other.
    expect(landings).toEqual([LANDINGS_WANTED, LANDINGS_WANTED])
    expect(live).toContain(SEED_2)
  })

  it("is the identity it was given, whether a seed or a key", async () => {
    const key = Ed25519KeyIdentity.generate()
    const byKey = withShapes({ who: ({ caller }) => caller }, { identity: key })
    const bySeed = withShapes({ who: ({ caller }) => caller }, { identity: 2 })

    await expect(byKey.canister.who()).resolves.toBe(
      key.getPrincipal().toText()
    )
    await expect(bySeed.canister.who()).resolves.toBe(SEED_2)
  })

  it("is the anonymous principal for a client that starts signed out, and refuses its updates", async () => {
    const calls: string[] = []
    const { canister, auth, requests } = withShapes(
      {
        who: ({ caller }) => caller,
        address: (seed) => {
          calls.push(seed)
          return seed
        },
      },
      { signedIn: false }
    )

    await expect(canister.who()).resolves.toBe(ANONYMOUS)
    await expect(canister.address("x")).rejects.toMatchObject({
      kind: "unauthenticated",
      mayHaveExecuted: false,
    })
    expect(calls).toEqual([])
    expect(requests.filter((request) => request.endpoint === "call")).toEqual(
      []
    )

    // `identity` is what a later sign-in signs in as.
    await auth.signIn()
    await expect(canister.address("x")).resolves.toBe("x")
    await expect(canister.who()).resolves.toBe(SEED_1)
  })

  it("signs in and out through the client, as an app does", async () => {
    const { client, canister } = withShapes(
      { who: ({ caller }) => caller },
      { identity: 2, signedIn: false }
    )
    const seen: string[] = []
    client.subscribe(() => seen.push(client.authState().status))

    await client.signIn()
    await expect(canister.who()).resolves.toBe(SEED_2)
    await client.signOut()
    await expect(canister.who()).resolves.toBe(ANONYMOUS)

    expect(seen).toEqual(["signed-in", "anonymous"])
  })

  it("is anonymous once the session expires, though the principal is still named", async () => {
    const { canister, auth } = withShapes({ who: ({ caller }) => caller })

    auth.expire()

    expect(auth.getStatus().state).toBe("expired")
    await expect(canister.who()).resolves.toBe(ANONYMOUS)
  })
})

describe("the handlers' values", () => {
  /** A small ICRC-1 ledger: balances by owner text, transfers debit the caller. */
  function ledger(balances: Map<string, bigint>) {
    const test = setup()
    const fee = 10_000n
    test.mock<icrc1.Actor>(icrc1.actor, LEDGER, {
      icrc1_fee: () => fee,
      icrc1_decimals: () => 8,
      icrc1_balance_of: ({ owner }) => balances.get(owner) ?? 0n,
      icrc1_minting_account: () => null,
      icrc1_supported_standards: () => [
        { name: "ICRC-1", url: "https://github.com/dfinity/ICRC-1" },
      ],
      icrc1_metadata: () => [["icrc1:symbol", { tag: "Text", value: "ICP" }]],
      icrc1_transfer: (arg, { caller }) => {
        const debit = arg.amount + fee
        const balance = balances.get(caller) ?? 0n
        if (balance < debit) {
          return {
            tag: "Err",
            value: { tag: "InsufficientFunds", value: { balance } },
          }
        }
        balances.set(caller, balance - debit)
        balances.set(
          arg.to.owner,
          (balances.get(arg.to.owner) ?? 0n) + arg.amount
        )
        return { tag: "Ok", value: 1n }
      },
    })
    return {
      ...test,
      canister: test.client.canister<icrc1.Actor>(icrc1.actor, { id: LEDGER }),
    }
  }

  const to = principal("rrkah-fqaaa-aaaaa-aaaaq-cai")
  const transfer = (amount: bigint): icrc1.TransferArg => ({
    to: { owner: to, subaccount: null },
    amount,
    fee: null,
    memo: null,
    from_subaccount: null,
    created_at_time: null,
  })

  it("take and return what a generated module's types say: bigint, principals, variants", async () => {
    const balances = new Map([[SEED_1, 1_000_000n]])
    const { canister } = ledger(balances)

    await expect(canister.icrc1_fee()).resolves.toBe(10_000n)
    await expect(canister.icrc1_decimals()).resolves.toBe(8)
    await expect(canister.icrc1_minting_account()).resolves.toBeNull()
    // A vec is one result, not the list of results.
    await expect(canister.icrc1_supported_standards()).resolves.toEqual([
      { name: "ICRC-1", url: "https://github.com/dfinity/ICRC-1" },
    ])
    await expect(canister.icrc1_metadata()).resolves.toEqual([
      ["icrc1:symbol", { tag: "Text", value: "ICP" }],
    ])
    // The handler returned `{ tag: "Ok", value }`; the client unwraps it.
    await expect(canister.icrc1_transfer(transfer(500n))).resolves.toBe(1n)
    await expect(
      canister.icrc1_balance_of({ owner: to, subaccount: null })
    ).resolves.toBe(500n)
    expect(balances.get(SEED_1)).toBe(1_000_000n - 500n - 10_000n)
  })

  it("reject a direct call with the typed Err arm when the handler returns one", async () => {
    const { canister } = ledger(new Map([[SEED_1, 5n]]))

    const failure: unknown = await canister
      .icrc1_transfer(transfer(500n))
      .catch((error: unknown) => error)

    expect(isReactorError(failure)).toBe(true)
    expect(failure).toMatchObject({
      kind: "canister_err",
      err: { tag: "InsufficientFunds", value: { balance: 5n } },
      mayHaveExecuted: false,
    })
  })

  it("take the arguments in order, then the context", async () => {
    const seen: unknown[][] = []
    const { canister } = withShapes({
      pair: (left, right, ctx) => {
        seen.push([left, right, ctx])
        return { left, right }
      },
    })

    await expect(canister.pair(7n, "seven")).resolves.toEqual({
      left: 7n,
      right: "seven",
    })
    expect(seen).toEqual([[7n, "seven", { caller: SEED_1 }]])
  })

  it("return one value, a tuple or nothing, as the method's results are", async () => {
    const { canister } = withShapes({
      one: async (n) => n + 1n,
      many: () => [1n, "two", true],
      nothing: () => undefined,
      note: () => undefined,
      small: (n) => n + 1,
      bytes: (bytes) => bytes.slice().reverse(),
      maybe: (value) => value,
    })

    await expect(canister.one(1n)).resolves.toBe(2n)
    await expect(canister.many()).resolves.toEqual([1n, "two", true])
    await expect(canister.nothing()).resolves.toBeUndefined()
    await expect(canister.note("hello")).resolves.toBeUndefined()
    await expect(canister.small(7)).resolves.toBe(8)
    await expect(canister.bytes(new Uint8Array([1, 2, 3]))).resolves.toEqual(
      new Uint8Array([3, 2, 1])
    )
    await expect(canister.maybe({ some: null })).resolves.toEqual({
      some: null,
    })
  })

  it("take and return a blob over a million bytes, as a wasm upload and download do", async () => {
    const chunk = new Uint8Array(2_000_000).fill(9)
    const { canister } = withShapes({ bytes: (bytes) => bytes })
    const reply = await canister.bytes(chunk)
    // Byte by byte, toEqual takes seconds on two million entries.
    expect(Buffer.from(reply).equals(Buffer.from(chunk))).toBe(true)
  })

  it("return as many values as the maxElements the test client was given", async () => {
    // A reply of values that take no bytes: past `@meantjs/schema`'s default
    // budget, within the one the test asked for.
    type Nulls = { nulls: (() => Promise<null[]>) & WithMode<"query"> }
    const nulls = c.service({ nulls: c.func([], [c.vec(c.null)], "query") })
    const test = setup({ maxElements: 1_200_000 })
    test.mock<Nulls>(nulls, SHAPES, {
      nulls: () => Array.from({ length: 1_100_000 }, () => null),
    })
    const canister = test.client.canister<Nulls>(nulls, { id: SHAPES })
    await expect(canister.nulls()).resolves.toHaveLength(1_100_000)
  })

  it("return a reply the client decodes under a maxElements below its length", async () => {
    // The client's budget is maxElements plus the reply's bytes, so 100
    // one-byte nats decode under maxElements 10, and the mock must send them.
    type Nats = { nats: (() => Promise<bigint[]>) & WithMode<"query"> }
    const nats = c.service({ nats: c.func([], [c.vec(c.nat)], "query") })
    const test = setup({ maxElements: 10 })
    test.mock<Nats>(nats, SHAPES, {
      nats: () => Array.from({ length: 100 }, (_, i) => BigInt(i)),
    })
    const canister = test.client.canister<Nats>(nats, { id: SHAPES })
    await expect(canister.nats()).resolves.toHaveLength(100)
  })

  it("make a void update that returns whatever it likes a method with no results", async () => {
    const seen: string[] = []
    const { canister } = withShapes({
      // A handler that stores a value and returns it by habit.
      note: (text) => {
        seen.push(text)
        return seen.length as never
      },
    })

    await expect(canister.note("a")).resolves.toBeUndefined()
    expect(seen).toEqual(["a"])
  })

  it("answer a oneway with the handler run, and a lower-case result like any other", async () => {
    const fired: string[] = []
    const { canister } = withShapes({
      fire: (text) => {
        fired.push(text)
      },
      outcome: (n) =>
        n === 0n ? { tag: "err", value: "zero" } : { tag: "ok", value: n },
    })

    await expect(canister.fire("now")).resolves.toBeUndefined()
    expect(fired).toEqual(["now"])
    await expect(canister.outcome(3n)).resolves.toBe(3n)
    await expect(canister.outcome(0n)).rejects.toMatchObject({
      kind: "canister_err",
      err: "zero",
    })
  })
})

describe("the paths a call takes", () => {
  it("answers a query method on the query path and an update on the call path", async () => {
    const { canister, requests } = withShapes({
      one: (n) => n,
      composite: (n) => n,
      bump: (n) => ({ tag: "ok", value: n }),
    })

    await canister.one(1n)
    await canister.composite(2n)
    await canister.bump(3n)

    expect(
      requests
        .filter((r) => r.endpoint === "query" || r.endpoint === "call")
        .map((r) => [r.endpoint, r.methodName, r.caller])
    ).toEqual([
      ["query", "one", SEED_1],
      ["query", "composite", SEED_1],
      ["call", "bump", SEED_1],
    ])
  })

  it("answers a query method sent as a replicated call, as a certified canister does", async () => {
    const test = setup()
    test.mock<shapes.Actor>(shapes.actor, SHAPES, { one: (n) => n * 2n })
    const certified = test.client.canister<shapes.Actor>(shapes.actor, {
      id: SHAPES,
      certified: true,
    })

    await expect(certified.one(4n)).resolves.toBe(8n)

    expect(canisterRequests(test)).toMatchObject([
      { endpoint: "call", methodName: "one" },
    ])
  })

  it("refuses to run an update method as a query", async () => {
    // The client believes `ping` is a query; the canister it mocks says it is
    // an update. A canister cannot answer a query call to an update method.
    const asQuery = c.service({ ping: c.func([], [c.text], "query") })
    const asUpdate = c.service({ ping: c.func([], [c.text], "update") })
    const test = setup()
    test.mock<{ ping: () => Promise<string> }>(asUpdate, SHAPES, {
      ping: () => "pong",
    })

    await expect(
      test.client
        .canister<{ ping: () => Promise<string> }>(asQuery, { id: SHAPES })
        .ping()
    ).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 5,
      message: expect.stringContaining("ping is an update method"),
    })
  })

  it("answers the management canister, routed by the effective canister id", async () => {
    const test = setup()
    const stopped: string[] = []
    test.mock<management.Actor>(management.actor, MANAGEMENT, {
      stop_canister: ({ canister_id }, { caller }) => {
        stopped.push(`${canister_id} by ${caller}`)
      },
      upload_chunk: ({ chunk }) => ({ hash: chunk.slice(0, 2) }),
    })
    const ic = test.client.canister<management.Actor>(management.actor, {
      id: MANAGEMENT,
    })

    await expect(
      ic.stop_canister({ canister_id: principal(SHAPES) })
    ).resolves.toBeUndefined()
    await expect(
      ic.upload_chunk({
        canister_id: principal(LEDGER),
        chunk: new Uint8Array([9, 8, 7]),
      })
    ).resolves.toEqual({ hash: new Uint8Array([9, 8]) })

    expect(stopped).toEqual([`${SHAPES} by ${SEED_1}`])
    expect(canisterRequests(test)).toMatchObject([
      {
        endpoint: "call",
        canisterId: MANAGEMENT,
        effectiveCanisterId: SHAPES,
        methodName: "stop_canister",
      },
      {
        endpoint: "call",
        canisterId: MANAGEMENT,
        effectiveCanisterId: LEDGER,
        methodName: "upload_chunk",
      },
    ])
  })

  it("replaces the canister at an id when it is mocked again", async () => {
    const test = setup()
    test.mock<shapes.Actor>(shapes.actor, SHAPES, { one: () => 1n })
    const canister = test.client.canister<shapes.Actor>(shapes.actor, {
      id: SHAPES,
    })
    await expect(canister.one(0n)).resolves.toBe(1n)

    test.mock<shapes.Actor>(shapes.actor, SHAPES, { one: () => 2n })

    await expect(canister.one(0n)).resolves.toBe(2n)
  })
})

describe("the failures a test makes happen", () => {
  it("rejects an update with the code reject() was given, and the handler ran once", async () => {
    let ran = 0
    const { canister, reject } = withShapes({
      bump: () => {
        ran += 1
        return reject(4, "not today")
      },
    })

    await expect(canister.bump(1n)).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 4,
      mayHaveExecuted: true,
      message: expect.stringContaining("not today"),
    })
    // A reject 4 proves the canister ran: it is never sent again.
    await sleep(1_100)
    expect(ran).toBe(1)
  })

  it("rejects a query too, and a query that was rejected may not have changed anything", async () => {
    const { canister, reject } = withShapes({ one: () => reject(4) })

    await expect(canister.one(1n)).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 4,
      mayHaveExecuted: false,
    })
  })

  it("rejects a call to a canister it holds none at with canister_not_found, on a query and an update", async () => {
    // Like a mainnet replica for an id inside its range that holds no
    // canister, the fake rejects with code 3 and IC0301. (A boundary node
    // answers HTTP 400 for an id outside every range; the code is the same.)
    const test = setup()
    const missing = test.client.canister<shapes.Actor>(shapes.actor, {
      id: LEDGER,
    })

    await expect(missing.one(1n)).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 3,
      code: "canister_not_found",
      mayHaveExecuted: false,
    })
    await expect(missing.bump(1n)).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 3,
      code: "canister_not_found",
      mayHaveExecuted: false,
    })
    expect(canisterRequests(test)).toHaveLength(2)
  })

  it("loses the reply to the next update only, and the handler ran exactly once", async () => {
    let ran = 0
    const { canister, dropNextReply, requests } = withShapes({
      bump: (n) => {
        ran += 1
        return { tag: "ok", value: n }
      },
    })
    dropNextReply()

    await expect(canister.bump(1n)).rejects.toMatchObject({
      kind: "outcome_unknown",
      mayHaveExecuted: true,
    })
    // Nothing re-sends it, however long the client waits.
    await sleep(1_100)
    expect(ran).toBe(1)
    expect(requests.filter((request) => request.dropped)).toMatchObject([
      { endpoint: "call", methodName: "bump" },
    ])

    // The loss was for that one call: the next works, and runs.
    await expect(canister.bump(2n)).resolves.toBe(2n)
    expect(ran).toBe(2)
  })

  it("refuses the next request with an HTTP status before the canister sees it", async () => {
    let ran = 0
    const { canister, refuseNext, requests } = withShapes({
      bump: (n) => {
        ran += 1
        return { tag: "ok", value: n }
      },
    })
    refuseNext(429)

    // A refused update is sent again once, and the second send is let through.
    await expect(canister.bump(5n)).resolves.toBe(5n)

    expect(ran).toBe(1)
    expect(canisterRequests({ requests })).toMatchObject([
      { refused: expect.stringContaining("429") },
      { methodName: "bump" },
    ])
  })

  it("traps when a handler throws anything but reject()", async () => {
    const { canister } = withShapes({
      bump: () => {
        throw new Error("the ledger is corrupt")
      },
    })

    await expect(canister.bump(1n)).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 5,
      mayHaveExecuted: true,
      message: expect.stringContaining("the ledger is corrupt"),
    })
  })

  it("traps a call to a method the test gave no handler, naming it", async () => {
    const { canister } = withShapes({ one: () => 1n })

    await expect(canister.who()).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 5,
      message: expect.stringContaining("no handler for who"),
    })
  })

  it("traps a call whose arguments do not decode with the mocked service", async () => {
    // The client sends a nat; the canister it mocks was told `one` takes text.
    const mocked = c.service({ one: c.func([c.text], [c.nat], "query") })
    const test = setup()
    test.mock<{ one: (text: string) => Promise<bigint> }>(mocked, SHAPES, {
      one: () => 1n,
    })
    const canister = test.client.canister<shapes.Actor>(shapes.actor, {
      id: SHAPES,
    })

    await expect(canister.one(1n)).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 5,
      message: expect.stringContaining("do not decode with the mocked service"),
    })
  })

  it("traps a handler that returns something its method's result does not hold", async () => {
    const { canister } = withShapes({
      one: () => "one" as never,
      many: () => [1n] as never,
    })

    await expect(canister.one(1n)).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 5,
      message: expect.stringContaining(
        "returned a value that is not its result"
      ),
    })
    await expect(canister.many()).rejects.toMatchObject({
      kind: "rejected",
      rejectCode: 5,
      message: expect.stringContaining("returns a tuple of 3 values"),
    })
  })
})

describe("a refusal aimed at one method or canister", () => {
  /** A canister that names no canister on the fake. */
  const NOWHERE = "2y4s5-zaaaa-aaad7-7777q-cai"
  const to = principal("rrkah-fqaaa-aaaaa-aaaaq-cai")
  const transferArg: icrc1.TransferArg = {
    to: { owner: to, subaccount: null },
    amount: 5n,
    fee: null,
    memo: null,
    from_subaccount: null,
    created_at_time: null,
  }

  /** A ledger at LEDGER and the shapes canister at SHAPES, counting runs. */
  function twoCanisters() {
    const runs = { transfer: 0, balance: 0, fee: 0, one: 0 }
    const test = setup()
    test.mock<icrc1.Actor>(icrc1.actor, LEDGER, {
      icrc1_fee: () => {
        runs.fee += 1
        return 10_000n
      },
      icrc1_balance_of: () => {
        runs.balance += 1
        return 7n
      },
      icrc1_transfer: () => {
        runs.transfer += 1
        return { tag: "Ok", value: 1n }
      },
    })
    test.mock<shapes.Actor>(shapes.actor, SHAPES, {
      one: (n) => {
        runs.one += 1
        return n
      },
    })
    return {
      ...test,
      runs,
      ledger: test.client.canister<icrc1.Actor>(icrc1.actor, { id: LEDGER }),
      shapes: test.client.canister<shapes.Actor>(shapes.actor, { id: SHAPES }),
    }
  }

  /** Whether each request for `method` was refused, in order. */
  const refusedOf = (test: Pick<Test, "requests">, method: string) =>
    test.requests
      .filter((request) => request.methodName === method)
      .map((request) => request.refused !== undefined)

  it.each([
    ["icrc1_transfer", "icrc1_balance_of"],
    ["icrc1_balance_of", "icrc1_transfer"],
  ] as const)(
    "refuses only %s while a concurrent %s is answered",
    async (refused, answered) => {
      const test = twoCanisters()
      // Three sends: the first, and the two re-sends the client allows itself
      // after a 429, for a read as for a write.
      test.refuseNext(429, { method: refused, times: 3 })

      const [transfer, balance] = await Promise.allSettled([
        test.ledger.icrc1_transfer(transferArg),
        test.ledger.icrc1_balance_of({ owner: to, subaccount: null }),
      ])
      const outcomes = { icrc1_transfer: transfer, icrc1_balance_of: balance }

      expect(outcomes[answered]).toMatchObject({ status: "fulfilled" })
      expect(outcomes[refused]).toMatchObject({
        status: "rejected",
        reason: {
          // A write refused three times may have run for all the client knows.
          kind:
            refused === "icrc1_transfer" ? "outcome_unknown" : "not_delivered",
          httpStatus: 429,
        },
      })
      expect(refusedOf(test, refused)).toEqual([true, true, true])
      expect(refusedOf(test, answered)).toEqual([false])
      expect(test.runs).toMatchObject(
        refused === "icrc1_transfer"
          ? { transfer: 0, balance: 1 }
          : { transfer: 1, balance: 0 }
      )
    }
  )

  it("refuses only the canister it names, mocked or not, whatever the method", async () => {
    const test = twoCanisters()
    test.refuseNext(400, { canister: SHAPES })
    test.refuseNext(400, { canister: NOWHERE })

    await expect(test.ledger.icrc1_fee()).resolves.toBe(10_000n)
    await expect(test.shapes.one(1n)).rejects.toMatchObject({
      kind: "not_delivered",
      httpStatus: 400,
    })
    // As a gateway answers for a canister that does not exist, not the reject
    // code 3 the fake would answer once the request got in.
    const nowhere = test.client.canister<icrc1.Actor>(icrc1.actor, {
      id: NOWHERE,
    })
    await expect(nowhere.icrc1_fee()).rejects.toMatchObject({
      kind: "not_delivered",
      httpStatus: 400,
    })

    expect(test.runs).toMatchObject({ fee: 1, one: 0 })
    // Each refusal was used once, so the next calls are answered.
    await expect(test.shapes.one(2n)).resolves.toBe(2n)
    expect(canisterRequests(test).map((r) => r.refused !== undefined)).toEqual([
      false,
      true,
      true,
      false,
    ])
  })

  it("aims at the canister a management call names, aaaaa-aa, not the canister it is routed by", async () => {
    const test = setup()
    const stopped: string[] = []
    test.mock<management.Actor>(management.actor, MANAGEMENT, {
      stop_canister: ({ canister_id }) => {
        stopped.push(`${canister_id}`)
      },
    })
    const ic = test.client.canister<management.Actor>(management.actor, {
      id: MANAGEMENT,
    })
    // Armed first, so a refusal matched by the routing id would be used here.
    test.refuseNext(400, { canister: SHAPES })
    test.refuseNext(403, { canister: MANAGEMENT })

    await expect(
      ic.stop_canister({ canister_id: principal(SHAPES) })
    ).rejects.toMatchObject({ kind: "not_delivered", httpStatus: 403 })
    await expect(
      ic.stop_canister({ canister_id: principal(SHAPES) })
    ).resolves.toBeUndefined()

    expect(stopped).toEqual([SHAPES])
    expect(
      canisterRequests(test).map((r) => [
        r.canisterId,
        r.effectiveCanisterId,
        r.refused !== undefined,
      ])
    ).toEqual([
      [MANAGEMENT, SHAPES, true],
      [MANAGEMENT, SHAPES, false],
    ])
  })

  it("is matched in the order refusals were armed, and the count form still refuses whatever comes next", async () => {
    // Read as 4.0.0-beta.1 reads it: `refuseNext(status, times?)` refuses the
    // next query or call of any method. An aimed refusal armed before it
    // does not hold it back, and waits for its own method.
    const test = twoCanisters()
    test.refuseNext(400, { method: "icrc1_transfer" })
    test.refuseNext(403, 2)

    await expect(test.ledger.icrc1_fee()).rejects.toMatchObject({
      httpStatus: 403,
    })
    await expect(test.shapes.one(1n)).rejects.toMatchObject({
      httpStatus: 403,
    })
    await expect(test.ledger.icrc1_transfer(transferArg)).rejects.toMatchObject(
      { kind: "not_delivered", httpStatus: 400 }
    )
    await expect(test.ledger.icrc1_fee()).resolves.toBe(10_000n)

    expect(test.runs).toMatchObject({ fee: 1, one: 0, transfer: 0 })
  })

  // dropNextReply({ method, canister, times }) (#882): the same matching as
  // refuseNext's, for a lost reply.
  it("dropNextReply({ method }) loses the write's reply, not a certified read's made first", async () => {
    const test = twoCanisters()
    const certified = test.client.canister<icrc1.Actor>(icrc1.actor, {
      id: LEDGER,
      certified: true,
    })
    test.dropNextReply({ method: "icrc1_transfer" })

    await expect(certified.icrc1_fee()).resolves.toBe(10_000n)
    await expect(test.ledger.icrc1_transfer(transferArg)).rejects.toMatchObject(
      { kind: "outcome_unknown", mayHaveExecuted: true }
    )
    expect(test.runs).toMatchObject({ fee: 1, transfer: 1 })
    expect(
      canisterRequests(test).map((r) => [r.methodName, r.dropped === true])
    ).toEqual([
      ["icrc1_fee", false],
      ["icrc1_transfer", true],
    ])
    // Used up: the next transfer is answered.
    await expect(test.ledger.icrc1_transfer(transferArg)).resolves.toBe(1n)
  })

  it("dropNextReply({ canister }) matches the canister a call names, aaaaa-aa for a management call", async () => {
    const test = setup()
    const stopped: string[] = []
    test.mock<management.Actor>(management.actor, MANAGEMENT, {
      stop_canister: ({ canister_id }) => {
        stopped.push(`${canister_id}`)
      },
    })
    test.mock<shapes.Actor>(shapes.actor, SHAPES, {
      bump: (n) => ({ tag: "ok", value: n }),
    })
    const ic = test.client.canister<management.Actor>(management.actor, {
      id: MANAGEMENT,
    })
    const shapesCanister = test.client.canister<shapes.Actor>(shapes.actor, {
      id: SHAPES,
    })
    // Aimed at SHAPES, the canister the management call is routed by: the
    // management call names aaaaa-aa, so it is answered and the drop waits.
    test.dropNextReply({ canister: SHAPES })

    await expect(
      ic.stop_canister({ canister_id: principal(SHAPES) })
    ).resolves.toBeUndefined()
    await expect(shapesCanister.bump(1n)).rejects.toMatchObject({
      kind: "outcome_unknown",
    })
    test.dropNextReply({ canister: MANAGEMENT })
    await expect(shapesCanister.bump(2n)).resolves.toBe(2n)
    await expect(
      ic.stop_canister({ canister_id: principal(SHAPES) })
    ).rejects.toMatchObject({ kind: "outcome_unknown" })

    expect(stopped).toEqual([SHAPES, SHAPES])
    expect(
      canisterRequests(test).map((r) => [r.canisterId, r.dropped === true])
    ).toEqual([
      [MANAGEMENT, false],
      [SHAPES, true],
      [SHAPES, false],
      [MANAGEMENT, true],
    ])
  })

  it("dropNextReply() with no argument still loses whatever call request comes next", async () => {
    const test = twoCanisters()
    const certified = test.client.canister<icrc1.Actor>(icrc1.actor, {
      id: LEDGER,
      certified: true,
    })
    test.dropNextReply()
    // A certified read goes out as a call: its reply is the one lost, and
    // the client sends the read again.
    await expect(certified.icrc1_fee()).resolves.toBe(10_000n)
    await expect(test.ledger.icrc1_transfer(transferArg)).resolves.toBe(1n)
    expect(
      canisterRequests(test).map((r) => [r.methodName, r.dropped === true])
    ).toEqual([
      ["icrc1_fee", true],
      ["icrc1_fee", false],
      ["icrc1_transfer", false],
    ])
    // The read is not an update: its handler ran for both requests.
    expect(test.runs).toMatchObject({ fee: 2, transfer: 1 })
  })
})

describe("the calls client.onCall reports", () => {
  it("are the calls a test makes, with no setup of its own: who a handler was told called, the reply, and the requests the fake saw", async () => {
    const test = withShapes({
      who: ({ caller }) => caller,
      bump: (n) => ({ tag: "ok", value: n }),
    })
    const events: CallEvent[] = []
    const stop = test.client.onCall((event) => {
      events.push(event)
    })

    await expect(test.canister.who()).resolves.toBe(SEED_1)
    test.auth.switchTo(2)
    // Refused once before the canister sees it: the client sends it again.
    test.refuseNext(429)
    await expect(test.canister.bump(5n)).resolves.toBe(5n)

    expect(events).toMatchObject([
      {
        phase: "start",
        id: 1,
        via: "direct",
        canisterId: SHAPES,
        method: "who",
        mode: "query",
        caller: SEED_1,
        args: [],
      },
      { phase: "success", id: 1, data: SEED_1, sends: 1 },
      {
        phase: "start",
        id: 2,
        via: "direct",
        canisterId: SHAPES,
        method: "bump",
        mode: "update",
        caller: SEED_2,
        args: [5n],
      },
      // The request the fake refused and the one it let through.
      { phase: "success", id: 2, data: 5n, sends: 2 },
    ])
    expect(canisterRequests(test)).toHaveLength(3)

    stop()
    await test.canister.who()
    expect(events).toHaveLength(4)
  })

  it("end as an error for the failures a test makes happen: a reject(), a lost reply, an Err a handler returns", async () => {
    const test = withShapes({
      one: () => test.reject(4, "not today"),
      bump: (n) =>
        n === 0n
          ? { tag: "err", value: "nothing to bump" }
          : { tag: "ok", value: n },
    })
    const ends: Exclude<CallEvent, { phase: "start" }>[] = []
    test.client.onCall((event) => {
      if (event.phase !== "start") ends.push(event)
    })

    await expect(test.canister.one(1n)).rejects.toMatchObject({
      kind: "rejected",
    })
    await expect(test.canister.bump(0n)).rejects.toMatchObject({
      kind: "canister_err",
    })
    test.dropNextReply()
    await expect(test.canister.bump(1n)).rejects.toMatchObject({
      kind: "outcome_unknown",
    })

    expect(ends).toMatchObject([
      {
        phase: "error",
        id: 1,
        sends: 1,
        error: { kind: "rejected", rejectCode: 4, method: "one" },
      },
      {
        phase: "error",
        id: 2,
        sends: 1,
        error: { kind: "canister_err", err: "nothing to bump" },
      },
      {
        phase: "error",
        id: 3,
        sends: 1,
        error: { kind: "outcome_unknown", mayHaveExecuted: true },
      },
    ])
    // The error of an event is the one the test's own call rejected with.
    const [, refused] = ends
    expect(
      refused?.phase === "error" &&
        isReactorError(refused.error, test.canister, "bump")
    ).toBe(true)
  })
})

describe("what it leaves alone", () => {
  it("never replaces or uses globalThis.fetch", async () => {
    const real = vi.fn(() => {
      throw new Error("the network was reached")
    })
    vi.stubGlobal("fetch", real)

    const test = setup()
    test.mock<shapes.Actor>(shapes.actor, SHAPES, {
      one: (n) => n,
      bump: (n) => ({ tag: "ok", value: n }),
    })
    test.dropNextReply()
    test.refuseNext(503)
    const canister = test.client.canister<shapes.Actor>(shapes.actor, {
      id: SHAPES,
    })
    await canister.one(1n)
    await canister.bump(1n).catch(() => undefined)
    await canister.bump(2n).catch(() => undefined)
    test.client.dispose()

    expect(globalThis.fetch).toBe(real)
    expect(real).not.toHaveBeenCalled()
  })

  it("keeps two test clients apart: their canisters, callers and logs", async () => {
    const first = setup({ identity: 1 })
    const second = setup({ identity: 2 })
    first.mock<shapes.Actor>(shapes.actor, SHAPES, {
      address: (seed, { caller }) => `first:${seed}:${caller}`,
    })
    second.mock<shapes.Actor>(shapes.actor, SHAPES, {
      address: (seed, { caller }) => `second:${seed}:${caller}`,
    })
    const call = (test: typeof first) =>
      test.client
        .canister<shapes.Actor>(shapes.actor, { id: SHAPES })
        .address("a")

    await expect(call(first)).resolves.toBe(`first:a:${SEED_1}`)
    await expect(call(second)).resolves.toBe(`second:a:${SEED_2}`)

    // Each log holds only its own client's call.
    expect(canisterRequests(first)).toMatchObject([{ caller: SEED_1 }])
    expect(canisterRequests(second)).toMatchObject([{ caller: SEED_2 }])
  })

  it("disposes its auth with the client once the client has used it, and leaves one it never built", async () => {
    // The client builds its auth on first use, and owns only what it built.
    // A test can therefore borrow `auth` from a client it never used and hand
    // it to another one.
    const unused = setup()
    unused.client.dispose()
    expect(unused.auth.disposed).toBe(false)

    const used = setup()
    expect(used.client.caller()).toBe(SEED_1)
    used.client.dispose()
    expect(used.auth.disposed).toBe(true)
  })

  it("owns its auth once a key, query options or a mutation run read the caller", async () => {
    // `queryKey()` and `queryOptions()` read the caller without calling or
    // subscribing, and a mutation from `mutationOptions()` reads it when it
    // runs: each makes the client build the auth, so it disposes it, as the
    // documentation says.
    const keyed = withShapes({ one: (n) => n })
    keyed.client.queryKey(keyed.canister)
    keyed.client.dispose()
    expect(keyed.auth.disposed).toBe(true)

    const read = withShapes({ one: (n) => n })
    read.client.queryOptions(read.canister, "one", 1n)
    read.client.dispose()
    expect(read.auth.disposed).toBe(true)

    const written = withShapes({ one: (n) => n })
    await written.client.mutationOptions(written.canister, "one").mutationFn(1n)
    written.client.dispose()
    expect(written.auth.disposed).toBe(true)
  })

  it("holds the fake's own root key, so no root key is ever fetched", async () => {
    const { canister, requests } = withShapes({ one: (n) => n })

    await canister.one(1n)

    expect(requests.map((request) => request.endpoint)).not.toContain("status")
  })
})

describe("the network it believes it is on", () => {
  const ONE = { one: (n: bigint) => n + 1n }

  it("is a replica of its own by default", async () => {
    const { client, canister } = withShapes(ONE)

    await expect(canister.one(1n)).resolves.toBe(2n)
    expect(client.network).toMatch(/^https?:\/\//)
  })

  it("is mainnet's key segment and host for `ic`, answered by the fake", async () => {
    const test = withShapes(ONE, { network: "ic" })

    await expect(test.canister.one(1n)).resolves.toBe(2n)

    expect(test.client.network).toBe("ic")
    expect(test.client.queryKey(test.canister, "one", 1n)).toContain("ic")
    // The client is on mainnet's host as far as it can tell (what it would
    // trust there, it trusts here); the fake answers on that host.
    expect(internalsOf(test.client).network.host).toBe("https://icp-api.io")
    expect(canisterRequests(test)).toMatchObject([{ canisterId: SHAPES }])
  })

  it("keeps the name a network object is given, and ignores a root key of its own", async () => {
    const test = withShapes(ONE, {
      network: {
        host: "https://replica.example.test",
        name: "staging",
        // Not the fake's key: the fake signs with its own, so this must go.
        rootKey: new Uint8Array(133).fill(1),
      },
    })

    await expect(test.canister.one(1n)).resolves.toBe(2n)
    expect(test.client.network).toBe("staging")
    expect(internalsOf(test.client).network.host).toBe(
      "https://replica.example.test"
    )
  })

  it("follows a local network to its host", async () => {
    const test = withShapes(ONE, { network: "local" })

    await expect(test.canister.one(1n)).resolves.toBe(2n)
    expect(test.client.network).toBe("local")
    expect(internalsOf(test.client).network.host).toBe("http://127.0.0.1:8000")
  })

  it("follows the environment's host for `env`", async () => {
    stubProcessEnv()
    // `env` outside a page says once that a { name } canister cannot resolve.
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const test = withShapes(ONE, { network: "env" })

    await expect(test.canister.one(1n)).resolves.toBe(2n)
    expect(test.client.network).toBe("https://icp-api.io")
  })

  it("works the same on a page, where createClient builds the auth itself", async () => {
    onPage()
    expect(typeof window).toBe("object")
    const { canister, auth } = withShapes({ who: ({ caller }) => caller })

    await expect(canister.who()).resolves.toBe(SEED_1)
    auth.switchTo(2)
    await expect(canister.who()).resolves.toBe(SEED_2)
  })
})

describe("what it refuses", () => {
  it("an option it does not have, naming it", () => {
    expect(() => createTestClient({ seed: 2 } as unknown as Options)).toThrow(
      /no option seed.*Its options: identity, signedIn/
    )
  })

  it("a boolean option that is not a boolean, and a network createClient would refuse", () => {
    onPage()
    // "false" is truthy: it started signed in, and trusted the ic_env cookie.
    expect(() =>
      createTestClient({ signedIn: "false" } as unknown as Options)
    ).toThrow(
      new TypeError(
        '[ic-reactor] createTestClient(): signedIn is true or false, got "false".'
      )
    )
    for (const network of [undefined, "ic", { host: "https://x.example" }]) {
      expect(() =>
        createTestClient({
          network,
          allowEnvConfig: "false",
        } as unknown as Options)
      ).toThrow(
        new TypeError(
          '[ic-reactor] allowEnvConfig is true or false, got "false".'
        )
      )
    }
    expect(() =>
      createTestClient({
        network: { host: "https://x.example", rootkey: new Uint8Array(133) },
      } as unknown as Options)
    ).toThrow(/a network object has no option rootkey\./)
    expect(() =>
      createTestClient({
        network: { host: "https://x.example", fetchRootKey: "false" },
      } as unknown as Options)
    ).toThrow(/fetchRootKey is true or false, got "false"\./)
  })

  it("an identity that is neither an Identity nor a seed, null included", () => {
    for (const identity of [null, "seed", {}, true]) {
      expect(() =>
        createTestClient({ identity } as unknown as Options)
      ).toThrow(/identity is an Identity or a seed/)
    }
  })

  it("a seed that is not a non-negative integer", () => {
    expect(() => createTestClient({ identity: -1 })).toThrow(RangeError)
    expect(() => createTestClient({ identity: 1.5 })).toThrow(RangeError)
  })

  it("a mock of something that is not a service, or an id that is not a canister", () => {
    const { mock } = setup()

    expect(() => mock(c.nat as never, SHAPES, {})).toThrow(
      /takes the service schema of a generated module/
    )
    expect(() =>
      mock<shapes.Actor>(shapes.actor, "not-a-canister", {})
    ).toThrow(/takes a canister id.*"not-a-canister"/)
  })

  it("handlers for a method the service lacks, or that are not functions", () => {
    const { mock } = setup()

    expect(() =>
      mock<shapes.Actor>(shapes.actor, SHAPES, {
        ...({ unknown_method: () => 1n } as object),
      })
    ).toThrow(/handler for unknown_method, which the service does not have/)
    expect(() =>
      mock<shapes.Actor>(shapes.actor, SHAPES, {
        one: 5 as never,
      })
    ).toThrow(/handler for one is a function.*got number/)
    expect(() =>
      mock<shapes.Actor>(shapes.actor, SHAPES, null as never)
    ).toThrow(/handlers as an object/)
  })

  it("a refusal that cannot be armed: a status, a count, an option, a method or a canister", () => {
    const { refuseNext } = setup()

    expect(() => refuseNext(200, { method: "icrc1_transfer" })).toThrow(
      new RangeError("refuseNext: 200 is not an HTTP error status (400 to 599)")
    )
    expect(() => refuseNext(429, { times: 0 })).toThrow(
      new RangeError("refuseNext: `times` is 0, not a count of at least 1")
    )
    expect(() => refuseNext(429, { methd: "icrc1_transfer" } as never)).toThrow(
      new TypeError(
        "refuseNext() has no option methd. Its options: method, canister, times."
      )
    )
    expect(() => refuseNext(429, { method: "" })).toThrow(
      new TypeError(
        'refuseNext: `method` is the name of a canister method, got ""'
      )
    )
    expect(() => refuseNext(429, { method: 5 } as never)).toThrow(
      new TypeError(
        "refuseNext: `method` is the name of a canister method, got number"
      )
    )
    expect(() => refuseNext(429, { canister: "ledger" })).toThrow(
      new TypeError(
        'refuseNext: `canister` is a canister id, such as "ryjl3-tyaaa-aaaaa-aaaba-cai" or "aaaaa-aa", got "ledger"'
      )
    )
    // dropNextReply takes the same options, checked the same way.
    const { dropNextReply } = setup()
    expect(() => dropNextReply({ times: 0 })).toThrow(
      new RangeError("dropNextReply: `times` is 0, not a count of at least 1")
    )
    expect(() => dropNextReply({ methd: "x" } as never)).toThrow(
      new TypeError(
        "dropNextReply() has no option methd. Its options: method, canister, times."
      )
    )
    expect(() => dropNextReply({ method: "" })).toThrow(
      new TypeError(
        'dropNextReply: `method` is the name of a canister method, got ""'
      )
    )
    expect(() => dropNextReply({ canister: "ledger" })).toThrow(
      new TypeError(
        'dropNextReply: `canister` is a canister id, such as "ryjl3-tyaaa-aaaaa-aaaba-cai" or "aaaaa-aa", got "ledger"'
      )
    )
    expect(() => dropNextReply(3 as never)).toThrow(
      new TypeError(
        "dropNextReply() takes { method, canister, times }, got number."
      )
    )
    // The published form is checked as it was.
    expect(() => refuseNext(429, 0)).toThrow(
      new RangeError("refuseNext: `times` is 0, not a count of at least 1")
    )
  })
})
