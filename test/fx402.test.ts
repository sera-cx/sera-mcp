import { describe, expect, it } from "vitest";
import { checkBinding, isPrivateHost } from "../src/tools/fx402.js";

const PAYTO = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
const ASSET = "0x08210F9170F89Ab7658F0B5E3fF39b0E03C594D4";
const req = { scheme: "fx", network: "eip155:11155111", asset: ASSET, amount: "10000000", payTo: PAYTO };
const rp = { recipient: PAYTO.toLowerCase(), outputToken: ASSET, minOutputAmount: "10010000" };

describe("fx402 binding", () => {
  it("accepts a quote that pays payTo at least amount of asset", () => {
    expect(checkBinding(rp, req, 11155111)).toBeNull();
  });
  it("rejects wrong recipient, token, short amount and chain", () => {
    expect(checkBinding({ ...rp, recipient: ASSET }, req, 11155111)).toMatch(/payTo/);
    expect(checkBinding({ ...rp, outputToken: PAYTO }, req, 11155111)).toMatch(/asset/);
    expect(checkBinding({ ...rp, minOutputAmount: "9999999" }, req, 11155111)).toMatch(/below/);
    expect(checkBinding(rp, req, 1)).toMatch(/chain/);
    expect(checkBinding(rp, { ...req, scheme: "exact" }, 11155111)).toMatch(/fx/);
  });
});

describe("fx402 url guard", () => {
  it("blocks private and loopback hosts", () => {
    for (const h of ["localhost", "127.0.0.1", "10.0.0.5", "192.168.1.1", "172.20.0.1", "169.254.169.254", "[::1]", "api.internal"]) {
      expect(isPrivateHost(h), h).toBe(true);
    }
    for (const h of ["api.example.com", "8.8.8.8", "172.32.0.1", "fcbank.com"]) {
      expect(isPrivateHost(h), h).toBe(false);
    }
  });
});
