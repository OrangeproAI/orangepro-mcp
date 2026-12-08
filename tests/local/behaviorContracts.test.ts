import { describe, expect, it } from "vitest";
import { extractBehaviorContracts } from "../../src/local/analyze/behaviorContracts.js";

describe("behavior contract extraction", () => {
  it("extracts Nest controller method contracts", () => {
    const contracts = extractBehaviorContracts(`
      import { Controller, Get, Post } from "@nestjs/common";

      @Controller("owners")
      export class OwnerController {
        @Get(":id")
        /**
         * Real Nest code commonly places docs between decorator and method.
         */
        async findOne() {}

        @Post()
        create() {}
      }
    `, "src/owners/owner.controller.ts");

    expect(contracts).toEqual([
      expect.objectContaining({
        kind: "http_endpoint",
        framework: "nestjs",
        method: "GET",
        path: "/owners/:id",
        handler: "findOne",
        controller: "OwnerController",
        title: "GET /owners/:id"
      }),
      expect.objectContaining({
        framework: "nestjs",
        method: "POST",
        path: "/owners",
        handler: "create",
        controller: "OwnerController",
        title: "POST /owners"
      })
    ]);
  });

  it("extracts Express and Fastify router contracts", () => {
    const contracts = extractBehaviorContracts(`
      router.get("/health", healthCheck);
      app.post("/orders", handlers.createOrder);
      router.route("/owners").get(owners.findOne).post(owners.create);
      fastify.patch("/orders/:id", { schema }, async (request, reply) => {});
    `, "src/routes/orders.ts");

    expect(contracts).toEqual([
      expect.objectContaining({
        framework: "express",
        method: "GET",
        path: "/health",
        handler: "healthCheck"
      }),
      expect.objectContaining({
        framework: "express",
        method: "POST",
        path: "/orders",
        handler: "handlers.createOrder"
      }),
      expect.objectContaining({
        framework: "express",
        method: "GET",
        path: "/owners",
        handler: "owners.findOne"
      }),
      expect.objectContaining({
        framework: "express",
        method: "POST",
        path: "/owners",
        handler: "owners.create"
      }),
      expect.objectContaining({
        framework: "fastify",
        method: "PATCH",
        path: "/orders/:id",
        handler: undefined
      })
    ]);
  });

  it("extracts file-route HTTP exports used by Medusa/Next-style APIs", () => {
    const contracts = extractBehaviorContracts(`
      export async function POST(req: Request) { return Response.json({ ok: true }); }
      export const GET = async () => Response.json([]);
    `, "packages/medusa/src/api/store/carts/[id]/complete/route.ts");

    expect(contracts).toEqual([
      expect.objectContaining({
        framework: "file_route",
        method: "POST",
        path: "/store/carts/:id/complete",
        handler: "POST",
        title: "POST /store/carts/:id/complete"
      }),
      expect.objectContaining({
        framework: "file_route",
        method: "GET",
        path: "/store/carts/:id/complete",
        handler: "GET",
        title: "GET /store/carts/:id/complete"
      })
    ]);
  });

  describe("Express route extraction boundaries", () => {
    const file = "src/routes/orders.js";
    const fields = (contracts: ReturnType<typeof extractBehaviorContracts>) =>
      contracts.map(({ framework, method, path, handler, file }) => ({ framework, method, path, handler, file }));

    it("normalizes a trailing slash and keeps one contract for duplicate calls", () => {
      const contracts = extractBehaviorContracts(`
        router.get("/orders/", getOrders);
        router.get("/orders/", getOrders);
      `, file);

      expect(fields(contracts)).toEqual([
        { framework: "express", method: "GET", path: "/orders", handler: "getOrders", file }
      ]);
      expect(contracts[0].title).toBe("GET /orders");
    });

    it("keeps the verb, parameter path and named handler of app.delete", () => {
      const contracts = extractBehaviorContracts(`
        app.delete("/orders/:id", removeOrder);
      `, file);

      expect(fields(contracts)).toEqual([
        { framework: "express", method: "DELETE", path: "/orders/:id", handler: "removeOrder", file }
      ]);
    });

    it("yields one contract per verb in a chained HEAD/OPTIONS route", () => {
      const contracts = extractBehaviorContracts(`
        router.route("/").head(headRoot).options(optionsRoot);
      `, file);

      expect(fields(contracts)).toEqual([
        { framework: "express", method: "HEAD", path: "/", handler: "headRoot", file },
        { framework: "express", method: "OPTIONS", path: "/", handler: "optionsRoot", file }
      ]);
      expect(new Set(contracts.map((contract) => contract.id)).size).toBe(2);
    });

    it("yields no contract for a computed method or a nonliteral path", () => {
      const contracts = extractBehaviorContracts(`
        const method = "get";
        const PATH = "/orders";
        router[method]("/orders", getOrders);
        router.get(PATH, getOrders);
      `, file);

      expect(contracts).toEqual([]);
    });

    it("keeps endpoint metadata for an inline arrow handler without inventing a handler name", () => {
      const contracts = extractBehaviorContracts(`
        app.post("/orders", (req, res) => {
          res.status(201).end();
        });
      `, file);

      expect(fields(contracts)).toEqual([
        { framework: "express", method: "POST", path: "/orders", handler: undefined, file }
      ]);
      expect(contracts[0].handler).toBeUndefined();
    });

    it("produces identical IDs and output when the same input is extracted twice", () => {
      const source = `
        router.get("/orders/", getOrders);
        router.get("/orders/", getOrders);
        app.delete("/orders/:id", removeOrder);
        router.route("/").head(headRoot).options(optionsRoot);
        router[method]("/orders", getOrders);
        router.get(PATH, getOrders);
        app.post("/orders", (req, res) => {
          res.status(201).end();
        });
      `;
      const first = extractBehaviorContracts(source, file);
      const second = extractBehaviorContracts(source, file);

      expect(first).toHaveLength(5);
      expect(second).toEqual(first);
      expect(second.map((contract) => contract.id)).toEqual(first.map((contract) => contract.id));
      expect(new Set(first.map((contract) => contract.id)).size).toBe(first.length);
    });
  });
});
