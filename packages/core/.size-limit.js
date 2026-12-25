// Core's own code, gzipped: `dist/index.js` with every peer left out, since
// size-limit adds each `peerDependencies` entry of this package to the check's
// `ignore` (and an `ignore: []` here does not stop it).
//
// The limit is tight on purpose, as react's is: measured 15,164 B with the
// builders refusing another copy's skipToken (#873; 14,957 B before that,
// +207 B; 14,750 B before resendOf held a re-send to the bytes and canister
// ids it went out with; 14,449 B before resendOf; 14,347 B on
// 4.0.0-beta.3), so it leaves 36 B. A change that
// grows core fails here, and its pull request states the size delta and
// raises this limit deliberately.
//
// What an app pays for core with its peers included is measured by
// `scripts/size-app/`, which declares no peers. Both run in `pnpm size`.
export default [
  {
    name: "Core Library",
    path: "dist/index.js",
    // With client.time() (#885) on top of v4: measured 15,487 B, so the limit moved from 15,200 B to 15.54 kB.
    // With expiresAt (#888) on top of v4: measured 15,646 B, so the limit moved from 15,540 B to 15.7 kB.
    // With client.encode() (#887) on top of v4: measured 15,774 B, so the limit moved from 15,700 B to 15.83 kB.
    // With client.canisterId() (#890) on top of v4: measured 15,809 B, so the limit moved from 15,830 B to 15.86 kB.
    // With maxElements (#932) on top of v4: measured 15,888 B, so the limit moved from 15,860 B to 15.94 kB.
    // With timeoutMs (#875) on top of v4: measured 16,269 B, so the limit moved from 15,940 B to 16.32 kB.
    // With strict createClient options (#938) on top of v4: measured 16,608 B, so the limit moved from 16,320 B to 16.66 kB.
    // With TanStack retries kept for app queries (#937) on top of v4: measured 16,669 B, so the limit moved from 16,660 B to 16.72 kB.
    // With a held-back write sent as its caller (#936) on top of v4: measured 17,194 B, so the limit moved from 16,720 B to 17.25 kB.
    // With a view per useClient() caller (#935) on top of v4: measured 17,347 B, so the limit moved from 17,250 B to 17.4 kB.
    // With #939 on top of v4: measured 17,645 B, so the limit moved from 17,400 B to 17.7 kB.
    // With #940 on top of v4: measured 17,818 B, so the limit moved from 17,700 B to 17.87 kB.
    // With #941 on top of v4: measured 17,980 B, so the limit moved from 17,870 B to 18.03 kB.
    // With #942 on top of v4: measured 18,118 B, so the limit moved from 18,030 B to 18.17 kB.
    // With #960 on top of v4: measured 18,281 B, so the limit moved from 18,170 B to 18.33 kB.
    // With #963 on top of v4: measured 18,489 B, so the limit moved from 18,330 B to 18.54 kB.
    // With #961 on top of v4: measured 18,505 B, so the limit moved from 18,540 B to 18.56 kB.
    // With #962 on top of v4: measured 18,577 B, so the limit moved from 18,560 B to 18.64 kB.
    // With #975 on top of v4: measured 18,622 B, so the limit moved from 18,640 B to 18.69 kB.
    // With #973 on top of v4: measured 18,721 B, so the limit moved from 18,690 B to 18.79 kB.
    // With #974 on top of v4: measured 18,825 B, so the limit moved from 18,790 B to 18.9 kB.
    // With #976 on top of v4: measured 18,833 B, so the limit moved from 18,900 B to 18.91 kB.
    // With #977 on top of v4: measured 18,834 B, so the limit moved from 18,910 B to 18.92 kB.
    // With #949 on top of v4: measured 18,841 B, so the limit moved from 18,920 B to 18.93 kB.
    // With #913 on top of v4: measured 18,975 B, so the limit moved from 18,930 B to 19.1 kB.
    // With client.time() refusing a time five minutes before an earlier one (#1066): measured 19,150 B (19,091 B before, +59 B), so the limit moved from 19,100 B to 19.2 kB.
    // With an update whose call got no answer read back and sent again as the same request (#1036): measured 19,566 B (19,150 B before, +416 B), so the limit moved from 19,200 B to 19.6 kB.
    // With a retried write refused after an attempt that may have executed (#1037): measured 19,972 B (19,583 B before, +389 B), so the limit moved from 19,600 B to 20 kB.
    // With the @tanstack/query-core floor at 5.89 and the code for older releases removed: measured 19,617 B (19,972 B before, -355 B), so the limit moved from 20,000 B to 19.67 kB.
    // With a caller's writes started over when the caller changes (#920): measured 19,890 B (19,617 B before, +273 B), so the limit moved from 19,670 B to 19.94 kB.
    // With the IC's time read again when a clock changes with the page open (after a refused ingress expiry, or an answer that fails the agent's own check of its time): measured 20,063 B (19,922 B before, +141 B), so the limit moved from 19,940 B to 20.07 kB.
    // With @icp-sdk/core 6.1.1 required and ic_env cookies that differ refused on a local page too: measured 20,078 B (20,063 B before, +15 B), so the limit moved from 20,070 B to 20.08 kB.
    // With client.onCall() and the CallEvent type (#1093): measured 20,628 B (20,078 B before, +550 B), so the limit moved from 20,080 B to 20.63 kB.
    // With identity attributes through one client (#917: `anonymous` and `attributes` on a canister target, client.requestAttributes()): measured 21,761 B (20,628 B before, +1,133 B), so the limit moved from 20,630 B to 21.77 kB.
    // With a read walked through its pages, queryOptions(..., { pages }): measured 22,129 B (21,761 B before, +368 B), so the limit moved from 21,770 B to 22.13 kB.
    // With a refused update sent again as the same signed request, and a write's latest expiry kept on every error of it: measured 22,217 B (22,129 B before, +88 B), so the limit moved from 22,130 B to 22.22 kB.
    limit: "22.22 kB",
    gzip: true,
  },
]
