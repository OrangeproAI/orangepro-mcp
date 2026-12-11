import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Proof rule v7, read without running pytest: the classifier of the Python proof script is taken from
// the script's own text and given pytest output written by hand in the `--tb=short` format. Each case
// that must NOT count is a way the rule could otherwise call a test's failure a catch when the owner's
// conditions do not hold (an independent read found them, 10 Dec 2026).

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const script = readFileSync(path.join(root, "scripts/spikes/python-dynamic-proof-spike.mjs"), "utf8");
const from = script.indexOf("function exactNodeIdPattern(");
const to = script.indexOf("/** Only direct literal equality");
type Verdict = { kind: string; catch?: string; expected?: string; raised?: string; reason?: string };
const classifyPytest = new Function(`${script.slice(from, to)}\nreturn classifyPytest;`)() as (
  run: { exitCode: number; output: string; timedOut: boolean },
  nodeid: string,
  testSource?: string
) => Verdict;

const NODE = "tests/test_a.py::test_x";
type Frame = [file: string, line: number, fn: string, text: string];

function output(frames: Frame[], exception: string, before = ""): string {
  const shown = frames.map(([file, line, fn, text]) => `${file}:${line}: in ${fn}\n    ${text}`).join("\n");
  return [
    "F                                                                        [100%]",
    "=================================== FAILURES ===================================",
    "____________________________________ test_x ____________________________________",
    `${before}${shown}`,
    `E   ${exception}`,
    "=========================== short test summary info ============================",
    `FAILED ${NODE} - ${exception}`,
    "1 failed in 0.01s",
    ""
  ].join("\n");
}

/** Judge a failure whose frame in the test is on the first line containing `at`; `deeper` adds a frame inside the code under test. */
function judge(source: string, at: string, exception: string, opts: { deeper?: boolean; before?: string } = {}): Verdict {
  const lines = source.split("\n");
  const line = lines.findIndex((text) => text.includes(at)) + 1;
  if (line < 1) throw new Error(`fixture has no line with: ${at}`);
  const frames: Frame[] = [["tests/test_a.py", line, "test_x", lines[line - 1].trim()]];
  if (opts.deeper !== false) frames.push(["src/m.py", 3, "f", "raise Y()"]);
  return classifyPytest({ exitCode: 1, output: output(frames, exception, opts.before), timedOut: false }, NODE, source);
}

const HEAD = "import pytest\nfrom m import f, g\n\n";
const test = (body: string, head = HEAD): string => `${head}def test_x():\n${body}`;
const counted = { kind: "assertionFailure", catch: "raised_other_exception" };
const NOT_COUNTED = "pytest failure raised before a trusted assertion mismatch";

describe("python proof rule v7: what counts", () => {
  it("counts a different exception raised in the body of the test's own with pytest.raises block", () => {
    expect(judge(test("    with pytest.raises(ValueError):\n        f()\n"), "f()", "KeyError: 'a'")).toMatchObject({ ...counted, expected: "ValueError", raised: "KeyError" });
    expect(judge(test("    with pytest.raises(ValueError, match='x') as info:  # why\n        if True:\n            f()\n"), "f()", "m.Other: no")).toMatchObject({ ...counted, raised: "m.Other" });
  });

  it("counts the call form when the exception comes from inside the callable", () => {
    expect(judge(test("    pytest.raises(ValueError, f, 1, key='a')\n"), "pytest.raises", "KeyError: 'a'")).toMatchObject({ ...counted, expected: "ValueError" });
    expect(judge(test("    pytest.raises((ValueError, TypeError), lambda: f(g(1)))\n"), "pytest.raises", "KeyError: 'a'")).toMatchObject(counted);
  });

  it("judges a chained exception by its last link", () => {
    const source = test("    with pytest.raises(ValueError):\n        f()\n");
    const before = "src/m.py:9: in f\n    inner()\nE   m.Duplicate: dup\n\nDuring handling of the above exception, another exception occurred:\n";
    expect(judge(source, "f()", "TypeError: exceptions must derive from BaseException", { before })).toMatchObject({ ...counted, raised: "TypeError" });
  });
});

describe("python proof rule v7: what must not count", () => {
  const refused = (verdict: Verdict): void => {
    expect(verdict.kind).toBe("otherError");
    expect(verdict.reason).toBe(NOT_COUNTED);
  };

  it("the call form: an error while the statement's own arguments are evaluated, or after the call returned", () => {
    refused(judge(test("    pytest.raises(ValueError, get_client().send, build())\n"), "pytest.raises", "AttributeError: 'NoneType' object has no attribute 'send'", { deeper: false }));
    refused(judge(test("    pytest.raises(ValueError, f, build())\n"), "pytest.raises", "KeyError: 'a'"));
    refused(judge(test("    pytest.raises(ValueError, client.send, 1)\n"), "pytest.raises", "AttributeError: 'NoneType' object has no attribute 'send'", { deeper: false }));
    refused(judge(test("    assert pytest.raises(SystemExit, f, ['x']).value.args[0]['code'] == 2\n"), "pytest.raises", "TypeError: 'NoneType' object is not subscriptable"));
    refused(judge(test("    setup(); pytest.raises(ValueError, f, 1)\n"), "pytest.raises", "KeyError: 'a'"));
    refused(judge(test("    check(pytest.raises(ValueError, f, 1))\n"), "pytest.raises", "KeyError: 'a'"));
  });

  it("a conditional context manager, a second context manager, a one-line with, the header line itself", () => {
    refused(judge(test("    with pytest.raises(ValueError) if bad else does_not_raise():\n        f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with (pytest.raises(ValueError) if bad else does_not_raise()):\n        f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with transaction(), pytest.raises(ValueError):\n        f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError), transaction():\n        f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError): f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(error_class()):  # type: ignore\n        f()\n"), "with pytest.raises", "TypeError: expected exception must be a BaseException type", { deeper: false }));
    refused(judge(test("    async with pytest.raises(ValueError):\n        f()\n"), "f()", "KeyError: 'a'"));
  });

  it("pytest.raises( written in a comment or a string, or as an argument of another call", () => {
    refused(judge(test("    f(1)  # later: pytest.raises(ValueError, f, 1)\n"), "f(1)", "KeyError: 'a'"));
    refused(judge(test("    with open(p) as fh:  # pytest.raises(ValueError) does not work here\n        f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with subtests.test(msg='pytest.raises(ValueError)'):\n        f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with mock.patch('a.b', side_effect=pytest.raises(ValueError)):\n        f()\n"), "f()", "KeyError: 'a'"));
  });

  it("a raises that is not pytest's, or a file where pytest is not the pytest module", () => {
    refused(judge(test("    with raises(ValueError):\n        f()\n", "import pytest\nfrom pytest import raises\nfrom m import f\n\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n        f()\n", "from m import f\nimport helpers as pytest\n\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n        f()\n", "import pytest\nfrom m import f\npytest = make_fake()\n\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n        f()\n", "from m import f\n\ndef other():\n    import pytest\n\n"), "f()", "KeyError: 'a'"));
  });

  it("a time-out or a cancellation under any name, and pytest's own outcomes", () => {
    const source = test("    with pytest.raises(ValueError):\n        f()\n");
    for (const name of ["TimeoutError", "subprocess.TimeoutExpired", "socket.timeout", "requests.exceptions.ReadTimeout", "func_timeout.exceptions.FunctionTimedOut", "trio.TooSlowError", "trio.Cancelled", "asyncio.exceptions.CancelledError", "billiard.exceptions.SoftTimeLimitExceeded", "hypothesis.errors.DeadlineExceeded", "Failed", "_pytest.outcomes.Failed", "_pytest.outcomes.Skipped", "builtins.KeyboardInterrupt", "SystemExit"]) {
      expect(judge(source, "f()", `${name}: x`).kind, name).toBe("otherError");
    }
  });

  it("text the reader cannot be sure of: a triple-quoted string, a backslash continuation, a tab, a fixture pulled in the block", () => {
    refused(judge(test('    note = """\n    with pytest.raises(ValueError):\n        text\n    """\n    with pytest.raises(ValueError):\n        f()\n'), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n        value = 1 + \\\n            2\n        f()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n\t\tf()\n"), "f()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n        request.getfixturevalue('db')\n"), "getfixturevalue", "ConnectionError: no"));
  });

  it("a line before the block, after it, in a nested function, or in a block of another function", () => {
    refused(judge(test("    g()\n    with pytest.raises(ValueError):\n        f()\n"), "g()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n        f()\n    g()\n"), "g()", "KeyError: 'a'"));
    refused(judge(test("    with pytest.raises(ValueError):\n        def inner():\n            g()\n        inner()\n"), "g()", "KeyError: 'a'"));
    const helper = "import pytest\nfrom m import f\n\ndef check():\n    with pytest.raises(ValueError):\n        f()\n\ndef test_x():\n    check()\n";
    refused(judge(helper, "check()", "KeyError: 'a'"));
  });

  it("an assert that fails inside the block keeps its old verdict, whatever its explanation prints", () => {
    const source = test("    with pytest.raises(ValueError):\n        assert f() == {'kind': 'a'}\n");
    const lines = ["F", "=================================== FAILURES ===================================", "____________________________________ test_x ____________________________________", "tests/test_a.py:6: in test_x", "    assert f() == {'kind': 'a'}", "E   AssertionError: assert {'kind': 'z'} == {'kind': 'a'}", "E     Differing items:", "E       kind: z", "=========================== short test summary info ============================", `FAILED ${NODE} - AssertionError`, ""];
    expect(classifyPytest({ exitCode: 1, output: lines.join("\n"), timedOut: false }, NODE, source)).toEqual({ kind: "assertionFailure", catch: "assertion" });
    const bare = lines.map((line) => (line.startsWith("E   AssertionError") ? "E   assert {'kind': 'z'} == {'kind': 'a'}" : line));
    expect(classifyPytest({ exitCode: 1, output: bare.join("\n"), timedOut: false }, NODE, source).catch).not.toBe("raised_other_exception");
  });

  it("the two older kinds are judged as before and gain only a label", () => {
    const source = test("    with pytest.raises(ValueError):\n        f()\n");
    const didNotRaise = output([["tests/test_a.py", 5, "test_x", "with pytest.raises(ValueError):"]], "Failed: DID NOT RAISE <class 'ValueError'>");
    expect(classifyPytest({ exitCode: 1, output: didNotRaise, timedOut: false }, NODE, source)).toEqual({ kind: "assertionFailure", catch: "did_not_raise" });
    expect(classifyPytest({ exitCode: 0, output: "1 passed", timedOut: false }, NODE, source)).toEqual({ kind: "passed" });
    expect(classifyPytest({ exitCode: 1, output: "", timedOut: true }, NODE, source).kind).toBe("otherError");
  });
});
