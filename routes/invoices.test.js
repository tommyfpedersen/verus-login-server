const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sdk = require("verusid-ts-client");
const { createInvoiceRouter } = require("./invoices");

const chain = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";
async function fixture(t, overrides = {}) {
  let verified = true;
  const calls = [];
  const env = {
    CHAIN: "VRSC", CHAIN_IADDRESS: chain, API: "http://rpc.invalid",
    PRIVATE_KEY: "test-signing-key", SIGNING_IADDRESS: chain,
    INVOICE_RECIPIENT_IADDRESS: chain, INVOICE_SERVICE_TOKEN: "test-service-token-abcdefghijklmnopqrstuvwxyz",
    INVOICE_MIN_VRSC: "0.00000001", INVOICE_MAX_VRSC: "100"
  };
  const client = {
    async getCurrentHeight() { return 100; },
    async createVerusPayInvoice(...args) {
      calls.push(args);
      return new sdk.primitives.VerusPayInvoice({ details: args[0], version: sdk.primitives.VERUSPAY_VERSION_3 });
    },
    async verifySignedVerusPayInvoice(invoice) {
      assert.equal(invoice.details.amount.toString(), calls.at(-1)[0].amount.toString());
      return verified;
    }
  };
  const app = express();
  app.use(express.json());
  app.use("/invoices", createInvoiceRouter({ env, sdk, client, ...overrides }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    calls, env,
    setVerified(value) { verified = value; },
    post(body, token = env.INVOICE_SERVICE_TOKEN) {
      return fetch(`http://127.0.0.1:${server.address().port}/invoices`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body)
      });
    }
  };
}

test("invoice uses login signer, integer units, fixed destination, expiry and SDK serialization", async t => {
  const f = await fixture(t);
  const body = { orderId: "order-1", amountVrsc: "12.12345678" };
  const response = await f.post(body);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.equal(result.data.amountSatoshis, "1212345678");
  assert.equal(result.data.expiryHeight, 130);
  assert.equal(result.data.signingIdentity, f.env.SIGNING_IADDRESS);
  const args = f.calls[0];
  assert.equal(args[1], f.env.SIGNING_IADDRESS);
  assert.equal(args[2], f.env.PRIVATE_KEY);
  assert.equal(args[5], chain);
  assert.equal(args[0].expires(), true);
  assert.equal(args[0].expiryheight.toNumber(), 130);
  assert.equal(args[0].destination.getAddressString(), chain);
  assert.ok(result.data.qrString);
  assert.ok(!JSON.stringify(result).includes(f.env.PRIVATE_KEY));
  const repeat = await (await f.post(body)).json();
  assert.deepEqual(repeat, result);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.post({ ...body, amountVrsc: "13" })).status, 409);
});

test("rejects unauthenticated and invalid invoice requests without signing", async t => {
  const f = await fixture(t);
  assert.equal((await f.post({ orderId: "test", amountVrsc: "1" }, "wrong")).status, 401);
  for (const amountVrsc of [1, "0", "-1", "1e2", "100.00000001", "0.000000001", "NaN"]) {
    assert.equal((await f.post({ orderId: "test", amountVrsc })).status, 400);
  }
  assert.equal((await f.post({ orderId: "test", amountVrsc: "1", recipient: chain })).status, 400);
  assert.equal(f.calls.length, 0);
});

test("fails closed for wrong network, missing config and invalid signature; failed orders can retry", async t => {
  t.mock.method(console, "error", () => {});
  const f = await fixture(t);
  f.env.CHAIN = "VRSCTEST";
  assert.equal((await f.post({ orderId: "one", amountVrsc: "1" })).status, 503);
  f.env.CHAIN = "VRSC";
  f.setVerified(false);
  assert.equal((await f.post({ orderId: "one", amountVrsc: "1" })).status, 502);
  f.setVerified(true);
  assert.equal((await f.post({ orderId: "one", amountVrsc: "1" })).status, 200);
  f.env.INVOICE_SERVICE_TOKEN = "";
  assert.equal((await f.post({ orderId: "two", amountVrsc: "1" })).status, 503);
});

test("concurrent retries share one invoice and pending generation is bounded", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let heights = 0;
  const client = {
    async getCurrentHeight() { heights++; await gate; return 100; },
    async createVerusPayInvoice(details) {
      return new sdk.primitives.VerusPayInvoice({ details, version: sdk.primitives.VERUSPAY_VERSION_3 });
    },
    async verifySignedVerusPayInvoice() { return true; }
  };
  const f = await fixture(t, { client });
  const first = f.post({ orderId: "first", amountVrsc: "1" });
  const retry = f.post({ orderId: "first", amountVrsc: "1.0" });
  const other = [1, 2, 3].map(n => f.post({ orderId: `other-${n}`, amountVrsc: "1" }));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(heights, 4);
  assert.equal((await f.post({ orderId: "overflow", amountVrsc: "1" })).status, 503);
  release();
  const responses = await Promise.all([first, retry, ...other]);
  assert.ok(responses.every(response => response.status === 200));
  assert.deepEqual(await responses[0].json(), await responses[1].json());
});
