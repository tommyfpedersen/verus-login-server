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
      return new sdk.primitives.VerusPayInvoice({
        details: args[0], version: args[0].isTagged() ? sdk.primitives.VERUSPAY_VERSION_4 : sdk.primitives.VERUSPAY_VERSION_3
      });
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
  for (const invoiceVersion of [2, 5, "4", null, true]) {
    assert.equal((await f.post({ orderId: "test", amountVrsc: "1", invoiceVersion })).status, 400);
  }
  assert.equal(f.calls.length, 0);
});

test("v4 invoices embed a stable order-specific tag in both wallet formats without changing payment details", async t => {
  const f = await fixture(t);
  const body = { orderId: "tagged-order-1", amountVrsc: "0.19153459", invoiceVersion: 4 };
  const response = await f.post(body);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.data.invoiceVersion, 4);
  assert.match(result.data.paymentTag, /^x[1-9A-HJ-NP-Za-km-z]{33}$/);
  for (const restored of [
    sdk.primitives.VerusPayInvoice.fromWalletDeeplinkUri(result.data.deepLink),
    sdk.primitives.VerusPayInvoice.fromQrString(result.data.qrString)
  ]) {
    assert.equal(restored.getVersionNoFlags().toNumber(), 4);
    assert.equal(restored.details.isTagged(), true);
    assert.equal(restored.details.tag.toAddress(), result.data.paymentTag);
    assert.equal(restored.details.amount.toString(), "19153459");
    assert.equal(restored.details.destination.getAddressString(), chain);
    assert.equal(restored.details.requestedcurrencyid, chain);
    assert.equal(restored.details.expiryheight.toNumber(), 130);
  }
  assert.deepEqual(await (await f.post(body)).json(), result);
  assert.equal((await f.post({ ...body, invoiceVersion: 3 })).status, 409);
  const different = await (await f.post({ ...body, orderId: "tagged-order-2" })).json();
  assert.notEqual(different.data.paymentTag, result.data.paymentTag);
  const restarted = await fixture(t);
  const regenerated = await (await restarted.post(body)).json();
  assert.equal(regenerated.data.paymentTag, result.data.paymentTag);
  const { Transaction, networks } = require("@bitgo/utxo-lib");
  const recipient = new sdk.primitives.TransferDestination({
    type: sdk.primitives.DEST_ID, destinationBytes: sdk.primitives.fromBase58Check(chain).hash
  });
  const hex = sdk.VerusIdInterface.createUnfundedCurrencyTransferTransaction(chain, [{
    currencies: { [chain]: result.data.amountSatoshis }, address: recipient, vdxftag: result.data.paymentTag
  }], result.data.expiryHeight);
  const transaction = Transaction.fromHex(hex, networks.verus);
  const script = new sdk.primitives.SmartTransactionScript();
  script.fromBuffer(transaction.outs[0].script);
  assert.equal(script.masterOptCC.toChunk().toString("hex"),
    "04030001011505" + sdk.primitives.fromBase58Check(result.data.paymentTag).hash.toString("hex"));
  assert.equal(script.paramsOptCC.destinations[0].toAddress(), chain);
  assert.equal(transaction.outs[0].value, 19153459);
});

test("v4 requests fail closed when the SDK strips or changes the tag", async t => {
  t.mock.method(console, "error", () => {});
  for (const mode of ["stripped", "changed"]) {
    const client = {
      async getCurrentHeight() { return 100; },
      async createVerusPayInvoice(details) {
        if (mode === "changed") {
          details.tag = sdk.primitives.CompactXAddressObject.fromAddress(
            sdk.primitives.toBase58Check(Buffer.alloc(20, 7), 137)
          );
        }
        return new sdk.primitives.VerusPayInvoice({
          details, version: mode === "stripped" ? sdk.primitives.VERUSPAY_VERSION_3 : sdk.primitives.VERUSPAY_VERSION_4
        });
      },
      async verifySignedVerusPayInvoice() { return true; }
    };
    const f = await fixture(t, { client });
    assert.equal((await f.post({ orderId: "tagged-order", amountVrsc: "1", invoiceVersion: 4 })).status, 502);
  }
});

test("tagged v4 invoices survive real offline signing and cryptographic verification", async t => {
  const { ECPair, networks } = require("@bitgo/utxo-lib");
  const key = ECPair.makeRandom({ network: networks.verus });
  const identity = {
    status: "active",
    identity: { identityaddress: chain, minimumsignatures: 1, primaryaddresses: [key.getAddress()] }
  };
  const offline = new sdk.VerusIdInterface(chain, "http://offline.invalid");
  const client = {
    async getCurrentHeight() { return 100; },
    async createVerusPayInvoice(details, signingId, wif, unused, height, chainId) {
      return offline.createVerusPayInvoice(details, signingId, wif, identity, height, chainId);
    },
    async verifySignedVerusPayInvoice(invoice) {
      assert.equal(invoice.isSigned(), true);
      return offline.verifySignedVerusPayInvoice(invoice, identity, chain);
    }
  };
  const f = await fixture(t, { client });
  f.env.PRIVATE_KEY = key.toWIF();
  const response = await f.post({ orderId: "signed-tag-test", amountVrsc: "0.01", invoiceVersion: 4 });
  assert.equal(response.status, 200);
  const result = await response.json();
  const restored = sdk.primitives.VerusPayInvoice.fromQrString(result.data.qrString);
  assert.equal(await offline.verifySignedVerusPayInvoice(restored, identity, chain), true);
  restored.details.tag = sdk.primitives.CompactXAddressObject.fromAddress(
    sdk.primitives.toBase58Check(Buffer.alloc(20, 9), 137)
  );
  assert.equal(await offline.verifySignedVerusPayInvoice(restored, identity, chain), false);
});

test("unsupported SDK capabilities return a safe failure stage without signing or leaking errors", async t => {
  const errors = [];
  t.mock.method(console, "error", (...args) => { errors.push(args.join(" ")); });
  const f = await fixture(t, { sdk: { ...sdk, primitives: { ...sdk.primitives, CompactXAddressObject: undefined } } });
  const response = await f.post({ orderId: "unsupported-tag-test", amountVrsc: "0.01", invoiceVersion: 4 });
  assert.equal(response.status, 502);
  const result = await response.json();
  assert.equal(result.stage, "sdk-capabilities");
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(JSON.stringify({ result, errors }), /test-signing-key|test-service-token/);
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
