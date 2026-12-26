const test = require("node:test");
const assert = require("node:assert/strict");
const { ECPair, networks } = require("@bitgo/utxo-lib");
const { primitives: p, VerusIdInterface } = require("verusid-ts-client");
const { verifyInvoiceTransaction, createBlockReadRpc } = require("./paymentVerification");

const chain = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";
const blockHash = "ab".repeat(32);
const tipHash = "cd".repeat(32);

async function fixture(outputs) {
  const tag = p.toBase58Check(Buffer.alloc(20, 7), 137);
  const destination = new p.TransferDestination({ type: p.DEST_ID, destinationBytes: p.fromBase58Check(chain).hash });
  const details = new p.VerusPayInvoiceDetails({
    amount: new p.BigNumber("1000000"), requestedcurrencyid: chain, destination,
    expiryheight: new p.BigNumber(200), tag: p.CompactXAddressObject.fromAddress(tag)
  }, p.VERUSPAY_VERSION_4);
  details.setFlags({ isTagged: true, expires: true });
  const key = ECPair.makeRandom({ network: networks.verus });
  const identity = { status: "active", identity: {
    identityaddress: chain, primaryaddresses: [key.getAddress()], minimumsignatures: 1
  } };
  const offline = new VerusIdInterface(chain, "http://offline.invalid");
  const invoice = await offline.createVerusPayInvoice(details, chain, key.toWIF(), identity, 100, chain);
  const payment = { currencies: { [chain]: "1000000" }, address: destination, vdxftag: tag };
  const hex = VerusIdInterface.createUnfundedCurrencyTransferTransaction(chain,
    outputs ? outputs(payment) : [payment], 200);
  const { Transaction } = require("@bitgo/utxo-lib");
  const txid = Transaction.fromHex(hex, networks.verus).getId();
  const raw = { txid, hex, blockhash: blockHash, confirmations: 6 };
  const block = { hash: blockHash, height: 150, tx: [txid] };
  const tip = { hash: tipHash, height: 155 };
  let canonical = blockHash;
  let bestCalls = 0;
  let changed = false;
  let missing = false;
  let wrongChain = false;
  const commands = [];
  const verus = {
    verifySignedVerusPayInvoice: (value) => offline.verifySignedVerusPayInvoice(value, identity, chain),
    getSignatureInfo: (...args) => offline.getSignatureInfo(...args),
    interface: {
      async request(request) {
        commands.push(request.cmd);
        const results = {
          getinfo: { chainid: wrongChain ? "other-chain" : chain },
          getrawtransaction: raw, getblock: block, getblockhash: canonical, getblockheader: tip
        };
        if (request.cmd === "getbestblockhash") {
          return { result: changed && bestCalls++ > 0 ? "ee".repeat(32) : tipHash };
        }
        if (request.cmd === "getrawtransaction" && missing) return { error: { code: -5 } };
        assert.ok(Object.hasOwn(results, request.cmd), `Unexpected RPC ${request.cmd}`);
        return { result: results[request.cmd] };
      }
    }
  };
  return {
    invoice, raw, block, tip, commands, verus, txid,
    setCanonical(value) { canonical = value; },
    changeTip() { changed = true; },
    setMissing() { missing = true; },
    setWrongChain() { wrongChain = true; },
    verify(blockRpc) { return verifyInvoiceTransaction({
      verus, primitives: p, invoiceDeepLink: invoice.toWalletDeeplinkUri(), txid, recipient: chain, signer: chain, blockRpc
    }); }
  };
}

test("read-only verification matches the signed tag, native amount, identity and canonical block", async () => {
  const f = await fixture();
  const result = await f.verify();
  assert.equal(result.status, "matched_confirmed");
  assert.equal(result.confirmations, 6);
  assert.deepEqual(result.outputIndexes, [0]);
  assert.equal(result.premiumActivated, false);
  assert.equal(result.readOnly, true);
  assert.equal(result.blockHeight, 150);
  assert.ok(f.commands.every(cmd => !/send|sign|fund/.test(cmd)));
});

test("wrong tags, wrong amounts, wrong recipients and untagged outputs never match", async () => {
  for (const modify of [
    payment => ({ ...payment, vdxftag: p.toBase58Check(Buffer.alloc(20, 8), 137) }),
    payment => ({ ...payment, currencies: { [chain]: "999999" } }),
    payment => ({ ...payment, address: new p.TransferDestination({
      type: p.DEST_ID, destinationBytes: Buffer.alloc(20, 9)
    }) }),
    payment => ({ ...payment, vdxftag: undefined })
  ]) {
    const f = await fixture(payment => [modify(payment)]);
    const result = await f.verify();
    assert.equal(result.status, "not_matched");
    assert.equal(result.confirmations, 6);
  }
  const duplicate = await fixture(payment => [payment, payment]);
  assert.equal((await duplicate.verify()).status, "ambiguous");
});

test("unconfirmed, expired, premature and orphaned payments remain distinct observations", async () => {
  const pending = await fixture();
  delete pending.raw.blockhash;
  pending.raw.confirmations = 0;
  assert.equal((await pending.verify()).status, "matched_unconfirmed");
  for (const [height, expected] of [[99, "before_invoice"], [200, "matched_confirmed"], [201, "expired"]]) {
    const f = await fixture();
    f.block.height = height;
    f.tip.height = 205;
    assert.equal((await f.verify()).status, expected);
  }
  const orphan = await fixture();
  orphan.setCanonical("ee".repeat(32));
  assert.equal((await orphan.verify()).status, "orphaned");
});

test("missing transactions are explicit; changed chains, wrong bytes and tampered invoices fail closed", async () => {
  const missing = await fixture();
  missing.setMissing();
  assert.equal((await missing.verify()).status, "not_found");
  const changed = await fixture();
  changed.changeTip();
  await assert.rejects(changed.verify(), /Chain changed/);
  const wrongChain = await fixture();
  wrongChain.setWrongChain();
  await assert.rejects(wrongChain.verify(), /not VRSC mainnet/);
  const wrongBytes = await fixture();
  wrongBytes.raw.hex = (await fixture(payment => [{ ...payment, currencies: { [chain]: "1" } }])).raw.hex;
  await assert.rejects(wrongBytes.verify(), /hash does not match/);
  const tampered = await fixture();
  tampered.invoice.details.tag = p.CompactXAddressObject.fromAddress(p.toBase58Check(Buffer.alloc(20, 8), 137));
  await assert.rejects(tampered.verify(), /Invalid invoice signature/);
});

test("the verifier endpoint requires service authentication and works without a signing key", async t => {
  const express = require("express");
  const sdk = require("verusid-ts-client");
  const { createInvoiceRouter } = require("./invoices");
  const f = await fixture();
  const env = {
    CHAIN: "VRSC", CHAIN_IADDRESS: chain, API: "http://offline.invalid",
    SIGNING_IADDRESS: chain, INVOICE_RECIPIENT_IADDRESS: chain,
    INVOICE_SERVICE_TOKEN: "test-service-token-abcdefghijklmnopqrstuvwxyz"
  };
  const app = express();
  app.use(express.json());
  app.use("/invoices", createInvoiceRouter({ env, sdk, client: f.verus }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (body, token = env.INVOICE_SERVICE_TOKEN) => fetch(
    `http://127.0.0.1:${server.address().port}/invoices/verify-transaction`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body)
    });

  const body = { txid: f.txid, invoiceDeepLink: f.invoice.toWalletDeeplinkUri() };
  assert.equal((await request(body, "wrong")).status, 401);
  assert.equal((await request({ ...body, txid: "invalid" })).status, 400);
  assert.equal((await request({ ...body, amountVrsc: "1" })).status, 400);
  const response = await request(body);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.equal(result.data.status, "matched_confirmed");
  assert.equal(result.data.premiumActivated, false);
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const originalRequest = f.verus.interface.request;
  f.verus.interface.request = request => request.cmd === "getblockheader"
    ? Promise.resolve({ error: { code: -32601, message: "private-upstream-error" } })
    : originalRequest(request);
  const failedResponse = await request(body);
  assert.equal(failedResponse.status, 503);
  const failure = await failedResponse.json();
  assert.equal(failure.stage, "getblockheader");
  assert.equal(failure.rpcCode, -32601);
  assert.doesNotMatch(JSON.stringify({ failure, logs }), /private-upstream-error|test-service-token/);
});

test("explicit REST block reads preserve canonical checks when JSON-RPC block methods are unavailable", async () => {
  const f = await fixture();
  f.block.tx = [{ txid: f.txid }];
  const urls = [];
  const blocks = new Map([[blockHash, f.block], ["150", f.block], [tipHash, f.tip]]);
  const blockRpc = createBlockReadRpc("https://blockchain.example/api/", async url => {
    urls.push(url.toString());
    return Response.json({ result: blocks.get(url.pathname.split("/").at(-1)) });
  });
  const result = await f.verify(blockRpc);
  assert.equal(result.status, "matched_confirmed");
  assert.equal(result.confirmations, 6);
  assert.equal(f.commands.includes("getblock"), false);
  assert.equal(f.commands.includes("getblockhash"), false);
  assert.equal(f.commands.includes("getblockheader"), false);
  assert.equal(urls[1], "https://blockchain.example/api/vrsc/blockchain/getblock/150");
  f.block.tx = [{ txid: "ee".repeat(32) }];
  await assert.rejects(f.verify(blockRpc), error => error.stage === "block-validation");
  f.block.tx = [{ txid: f.txid }];
  blocks.set("150", { ...f.block, hash: "ee".repeat(32) });
  assert.equal((await f.verify(blockRpc)).status, "orphaned");
  blocks.set("150", { ...f.block, height: 151 });
  await assert.rejects(f.verify(blockRpc), /Invalid block REST response/);
  const failed = createBlockReadRpc("https://blockchain.example/", async () => new Response(null, { status: 503 }));
  await assert.rejects(f.verify(failed), error => error.stage === "getblock" && error.rpcCode === 503);
});
