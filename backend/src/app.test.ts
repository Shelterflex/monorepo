import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { createApp } from "./app.js";

describe("createApp - STAKING_ENABLED flag", () => {
  let app: any;

  describe("with STAKING_ENABLED=false", () => {
    beforeAll(() => {
      process.env.FEATURE_FLAG_STAKING_ENABLED = "false";
      app = createApp();
    });

    afterAll(() => {
      delete process.env.FEATURE_FLAG_STAKING_ENABLED;
    });

    it("refuses /api/v1/staking/* routes", async () => {
      const response = await request(app)
        .get("/api/v1/staking/pools")
        .set("Accept", "application/json");

      expect(response.status).toBe(403);
    });

    it("refuses /api/v1/staking POST requests", async () => {
      const response = await request(app)
        .post("/api/v1/staking/stake")
        .set("Accept", "application/json")
        .set("Content-Type", "application/json")
        .send({});

      expect(response.status).toBe(403);
    });
  });

  describe("with STAKING_ENABLED=true", () => {
    beforeAll(() => {
      process.env.FEATURE_FLAG_STAKING_ENABLED = "true";
      app = createApp();
    });

    afterAll(() => {
      delete process.env.FEATURE_FLAG_STAKING_ENABLED;
    });

    it("allows /api/v1/staking/* routes to pass the flag check", async () => {
      const response = await request(app)
        .get("/api/v1/staking/pools")
        .set("Accept", "application/json");

      // Should not be 403 Forbidden from the flag check
      // May be 404/500 from the actual route handler, but not 403
      expect(response.status).not.toBe(403);
    });
  });
});
