import { describe, expect, it } from "vitest";
import { listMemberSites, reachesInFile, statementStartFor } from "../../src/local/analyze/memberSites.js";
import { describeTarget } from "../../src/local/contracts/targetRecord.js";

// Private members are places for an exact edit, never behaviors of their own (pre-registration PM, 5 Dec 2026).
const SOURCE = [
  "function helper(n) { return n + 1; }",
  "const arrow = (n) => helper(n);",
  "export class Server {",
  "  #clients = new Map();",
  "  constructor() { this.bus.on('x', this.#onEvent.bind(this)); }",
  "  start() { this.wss.on('connection', ws => this.#onConnection(ws)); }",
  "  #onConnection(ws) { ws.on('message', m => this.#onMessage(ws, m)); }",
  "  #onMessage(ws, m) { if (m.kind === 'a') { this.#onA(ws); } }",
  "  #onA(ws) { return arrow(ws.id); }",
  "  #onEvent(e) { return e; }",
  "  get size() { return this.#count(); }",
  "  set size(value) { this.#clients.clear(); }",
  "  #count() { return this.#clients.size; }",
  "  total() { return this.size; }",
  "  static make() { return Server.build(); }",
  "  static build() { return new Server(); }",
  "  private legacy(): number { return 1; }",
  "  protected hook(): void {}",
  "}",
  "export class Other {",
  "  run() { return this.#onA(); }",
  "  #onA() { return 2; }",
  "}",
  ""
].join("\n");

describe("class members as places for an exact edit", () => {
  it("lists private methods, accessors and the constructor under the class's name", () => {
    const names = listMemberSites(SOURCE).map((site) => site.name);
    expect(names).toEqual([
      "Server.constructor", "Server.start", "Server.#onConnection", "Server.#onMessage", "Server.#onA", "Server.#onEvent",
      "Server.size", "Server.size:set", "Server.#count", "Server.total", "Server.make", "Server.build", "Server.legacy", "Server.hook",
      "Other.run", "Other.#onA"
    ]);
  });

  it("describes a private member with the name it is declared under, and only when asked to", () => {
    const bytes = Buffer.from(SOURCE);
    expect(describeTarget(bytes, "Server.#onMessage")).toEqual({ ok: false, refused: "symbol_not_found" });
    const described = describeTarget(bytes, "Server.#onMessage", { members: true });
    expect(described.ok && described.target).toMatchObject({ name: "Server.#onMessage", mutation_route: "position", declared_name: "#onMessage" });
    const setter = describeTarget(bytes, "Server.size:set", { members: true });
    expect(setter.ok && setter.target).toMatchObject({ mutation_route: "position", declared_name: "size" });
    const getter = describeTarget(bytes, "Server.size", { members: true });
    expect(getter.ok && getter.target.body && SOURCE.slice(0, 0) === "").toBe(true);
  });

  it("follows a body to the members it refers to, through callbacks and other members of the same file", () => {
    expect(reachesInFile(SOURCE, "Server.start", "Server.#onConnection")).toBe(true);
    expect(reachesInFile(SOURCE, "Server.start", "Server.#onA")).toBe(true); // start → #onConnection → #onMessage → #onA
    expect(reachesInFile(SOURCE, "Server.start", "arrow")).toBe(true);
    expect(reachesInFile(SOURCE, "Server.start", "helper")).toBe(true);
    expect(reachesInFile(SOURCE, "Server.total", "Server.#count")).toBe(true); // through the getter
    expect(reachesInFile(SOURCE, "Server.make", "Server.build")).toBe(true); // a static call
  });

  it("does not follow what the body never refers to", () => {
    expect(reachesInFile(SOURCE, "Server.start", "Server.#onEvent")).toBe(false); // only the constructor registers it
    expect(reachesInFile(SOURCE, "Server.constructor", "Server.#onEvent")).toBe(true);
    expect(reachesInFile(SOURCE, "Server.start", "Other.#onA")).toBe(false); // the same name in another class
    expect(reachesInFile(SOURCE, "Other.run", "Server.#onA")).toBe(false);
    expect(reachesInFile(SOURCE, "Server.#onA", "Server.start")).toBe(false); // reach has a direction
    expect(reachesInFile(SOURCE, "Server.start", "Server.missing")).toBe(false);
    expect(reachesInFile("class {", "a", "b")).toBe(false); // a file that does not parse reaches nothing
  });
});

describe("the statement that holds an edit", () => {
  const CODE = [
    "export function pick(items: number[], flag: boolean): number {",
    "  if (items.length === 0) {",
    "    return 0;",
    "  }",
    "  if (flag) return items[0];",
    "  const total = items.reduce((a, b) => a + b, 0);",
    "  return total * 2;",
    "}",
    ""
  ].join("\n");
  const bytes = Buffer.from(CODE);
  const at = (text: string): [number, number] => {
    const start = bytes.indexOf(text);
    return [start, start + Buffer.byteLength(text)];
  };

  it("is the statement in the nearest block, so a mark before it runs only when that statement is reached", () => {
    expect(statementStartFor(bytes, ...at("b, 0)"))).toBe(bytes.indexOf("const total"));
    expect(statementStartFor(bytes, ...at("total * 2"))).toBe(bytes.indexOf("return total"));
    expect(statementStartFor(bytes, ...at("return 0;"))).toBe(bytes.indexOf("return 0;")); // the edit is the whole statement
  });

  it("falls back when the statement is not directly in a block, or the bytes are not inside one statement", () => {
    // `if (flag) return items[0];` has no braces: a mark cannot go before the `return` alone.
    expect(statementStartFor(bytes, ...at("items[0]"))).toBe(bytes.indexOf("if (flag)"));
    const [start] = at("return 0;");
    const [, end] = at("return total * 2;");
    expect(statementStartFor(bytes, start, end)).toBeNull();
    expect(statementStartFor(Buffer.from("function ("), 0, 3)).toBeNull();
  });
});
