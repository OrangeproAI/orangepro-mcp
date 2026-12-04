# Dynamic Proof Fixtures

This directory contains test fixtures used to verify OrangePro's targeted mutation proof verdict rules.

> **Note:** These examples document current verdict rules only. They do not by themselves demonstrate a full after-merge run, and they do not show that every valid fault is detected.

## How the Fixtures Are Run

Do **not** run individual fixture files directly with Vitest or Jest. The outer test harness in [`tests/local/dynamicProofSpike.test.ts`](../../dynamicProofSpike.test.ts) invokes `scripts/spikes/dynamic-proof-spike.mjs`, which supplies the runner paths (`--vitest-bin`, `--jest-bin`) and temporary workspace isolation for each baseline and changed run.

Run the five documented cases together with:

```bash
npm exec -- vitest run tests/local/dynamicProofSpike.test.ts -t 'marks order.real.test.ts|keeps order.substituted.test.ts|pre-assertion runtime|lifecycle hook|equivalent-value mutation of a free function' --pool=forks --poolOptions.forks.maxForks=1
```

## Documented Examples

| Fixture | Target | Outer Test (`dynamicProofSpike.test.ts`) | Verdict (`status`) |
| --- | --- | --- | --- |
| `nest-like/src/order.real.test.ts` | `OrderService.createOrder` (`nest-like/src/order.service.ts`) | `marks order.real.test.ts as proven when mutating the real body kills the assertion` | `proven` |
| `nest-like/src/order.substituted.test.ts` | `OrderService.createOrder` (`nest-like/src/order.service.ts`) | `keeps order.substituted.test.ts unproven when mutating the real body does not affect the test` | `not_exercised` |
| `nest-like/src/order.crash-before-assert.test.ts` | `OrderService.createOrder` (`nest-like/src/order.service.ts`) | `does not count a pre-assertion runtime failure as proof` | `associated_non_assertion_failure` |
| `nest-like/src/order.hook-assert.test.ts` | `OrderService.createOrder` (`nest-like/src/order.service.ts`) | `does not count a lifecycle hook assertion as proof` | `associated_non_assertion_failure` |
| `free-fn/src/compute-arrow.test.ts` | `compute` (`free-fn/src/compute-arrow.ts`) | `keeps an equivalent-value mutation of a free function associated (survives, no false proof)` | `associated_survived` |

### 1. `nest-like/src/order.real.test.ts` — `proven`

- **Target:** `OrderService.createOrder` in `nest-like/src/order.service.ts`
- **Outer test:** `marks order.real.test.ts as proven when mutating the real body kills the assertion`
- **Replacement:** `sentinelReturn` (`return {"id":"mutant-order","total":-1,"source":"mutant"};`)
- **Expectation:** Baseline passes (`exitCode === 0`). The changed run fails at the test's own `expect(result).toEqual(...)` assertion (`mutant.assertionFailure === true`), producing `status: "proven"` (`proven: true`).
- **Why it matters:** Confirms that when a test binds to the real implementation and asserts on its output, a behavioral change in the target is detected by the test's assertion.

### 2. `nest-like/src/order.substituted.test.ts` — `not_exercised`

- **Target:** `OrderService.createOrder` in `nest-like/src/order.service.ts`
- **Outer test:** `keeps order.substituted.test.ts unproven when mutating the real body does not affect the test`
- **Replacement:** `sentinelReturn` (`return {"id":"mutant-order","total":-1,"source":"mutant"};`)
- **Expectation:** Both the baseline and changed runs pass (`exitCode === 0`), producing `status: "not_exercised"` (`proven: false`).
- **Why it matters:** The test replaces `OrderService` with `fakeService` via `useValue`, so the changed body of `OrderService.createOrder` never runs. Because the test never reaches the change, it says nothing about whether a real break would be caught (`not_exercised`, not `associated_survived`).

### 3. `nest-like/src/order.crash-before-assert.test.ts` — `associated_non_assertion_failure`

- **Target:** `OrderService.createOrder` in `nest-like/src/order.service.ts`
- **Outer test:** `does not count a pre-assertion runtime failure as proof`
- **Replacement:** `return null;`
- **Expectation:** Baseline passes. In the changed run, `result.source.toUpperCase()` throws a runtime error before reaching `expect(source).toBe("REAL")`, so `mutant.assertionFailure === false` and the verdict is `status: "associated_non_assertion_failure"` (`proven: false`).
- **Why it matters:** A runtime crash before the assertion does not verify that the test's assertion checks the target's behavior, so it must not be counted as `proven`.

### 4. `nest-like/src/order.hook-assert.test.ts` — `associated_non_assertion_failure`

- **Target:** `OrderService.createOrder` in `nest-like/src/order.service.ts`
- **Outer test:** `does not count a lifecycle hook assertion as proof`
- **Replacement:** `return null;`
- **Expectation:** Baseline passes. In the changed run, the assertion inside `beforeEach` fails rather than the `it(...)` test body, so `mutant.assertionFailure === false` and the verdict is `status: "associated_non_assertion_failure"` (`proven: false`).
- **Why it matters:** Only an assertion failure in the test body itself establishes proof; failures in lifecycle hooks (`beforeEach`) are classified as `associated_non_assertion_failure`.

### 5. `free-fn/src/compute-arrow.test.ts` — `associated_survived`

- **Target:** `compute` in `free-fn/src/compute-arrow.ts`
- **Outer test:** `keeps an equivalent-value mutation of a free function associated (survives, no false proof)`
- **Replacement:** `freeFnEquivalent` (`return {"value":5,"source":"real"};`)
- **Expectation:** Baseline passes (`compute(2, 3)` returns `{ value: 5, source: "real" }`). The changed run also passes because the replacement returns the exact same object (`mutant.assertionFailure === false`), producing `status: "associated_survived"` (`proven: false`).
- **Why it matters:** The real function was exercised, and the test survived an equivalent-value replacement without producing a false `proven` result.
