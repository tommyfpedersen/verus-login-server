const { Router } = require("express");
const { timingSafeEqual, createHash } = require("node:crypto");
const { verifyInvoiceTransaction, VerificationError, createBlockReadRpc } = require("./paymentVerification");

const MAINNET = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";

function amountUnits(value) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,8})(\.\d{1,8})?$/.test(value)) {
    return null;
  }
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 100000000n + BigInt(fraction.padEnd(8, "0"));
}

function createInvoiceRouter({ env = process.env, sdk, client, now = Date.now, fetchImpl = fetch } = {}) {
  const router = Router();
  const pending = new Map();
  const lifetime = 30 * 60 * 1000;
  let active = 0;
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const secret = env.INVOICE_SERVICE_TOKEN;
    if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) {
      console.error("Invoice service requires INVOICE_SERVICE_TOKEN (at least 32 bytes)");
      return res.status(503).json({ success: false, error: "Invoice service is not configured." });
    }
    const supplied = /^Bearer (\S+)$/i.exec(req.headers.authorization || "")?.[1] || "";
    const a = Buffer.from(supplied);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return res.status(401).json({ success: false, error: "Service authentication required." });
    }
    next();
  });
  router.post("/verify-transaction", async (req, res) => {
    if (env.CHAIN !== "VRSC" || env.CHAIN_IADDRESS !== MAINNET || !env.API ||
        !env.INVOICE_RECIPIENT_IADDRESS || !env.SIGNING_IADDRESS) {
      return res.status(503).json({ success: false, error: "Invoice verifier is not configured." });
    }
    const { txid, invoiceDeepLink } = req.body || {};
    if (typeof txid !== "string" || !/^[a-f0-9]{64}$/.test(txid) ||
        typeof invoiceDeepLink !== "string" || invoiceDeepLink.length > 16000 ||
        !/^i[a-z0-9]{33}:\/\/x-callback-url\/i[a-z0-9]{33}\/[a-z0-9_-]+$/i.test(invoiceDeepLink) ||
        Object.keys(req.body).some(key => !["txid", "invoiceDeepLink"].includes(key))) {
      return res.status(400).json({ success: false, error: "Provide txid and a signed invoice deep link." });
    }
    if (active >= 4) return res.status(503).json({ success: false, error: "Invoice service is busy. Try again later." });
    active++;
    try {
      const library = sdk || require("verusid-ts-client");
      const verus = client || new library.VerusIdInterface(env.CHAIN, env.API, { timeout: 15000 });
      const data = await verifyInvoiceTransaction({
        verus, primitives: library.primitives, txid, invoiceDeepLink,
        recipient: env.INVOICE_RECIPIENT_IADDRESS, signer: env.SIGNING_IADDRESS,
        ...(env.INVOICE_BLOCKCHAIN_API_BASE_URL
          ? { blockRpc: createBlockReadRpc(env.INVOICE_BLOCKCHAIN_API_BASE_URL, fetchImpl) } : {})
      });
      return res.json({ success: true, data });
    } catch (error) {
      const diagnostic = error instanceof VerificationError
        ? { stage: error.stage, ...(error.rpcCode !== undefined ? { rpcCode: error.rpcCode } : {}) }
        : { stage: "invoice-or-transaction-validation" };
      console.error("Read-only invoice transaction verification failed:", diagnostic);
      return res.status(503).json({
        success: false, error: "Unable to verify this transaction. Please try again.", ...diagnostic
      });
    } finally {
      active--;
    }
  });
  router.post("/", async (req, res) => {
    const min = amountUnits(env.INVOICE_MIN_VRSC);
    const max = amountUnits(env.INVOICE_MAX_VRSC);
    if (env.CHAIN !== "VRSC" || env.CHAIN_IADDRESS !== MAINNET ||
        !env.API || !env.PRIVATE_KEY || !env.SIGNING_IADDRESS ||
        !env.INVOICE_RECIPIENT_IADDRESS || min === null || max === null || min <= 0n || max < min) {
      console.error("Invoice service mainnet configuration is incomplete or invalid");
      return res.status(503).json({ success: false, error: "Invoice service is not configured." });
    }
    const { orderId, amountVrsc, invoiceVersion = 3 } = req.body || {};
    const units = amountUnits(amountVrsc);
    if (typeof orderId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(orderId) ||
        units === null || units < min || units > max ||
        ![3, 4].includes(invoiceVersion) ||
        Object.keys(req.body).some(key => !["orderId", "amountVrsc", "invoiceVersion"].includes(key))) {
      return res.status(400).json({ success: false, error: "Provide orderId, amountVrsc within the configured limits, and optional invoiceVersion (3 or 4)." });
    }
    for (const [key, entry] of pending) {
      if (entry.finished && entry.expiresAt <= now()) pending.delete(key);
    }
    const existing = pending.get(orderId);
    if (existing && (existing.units !== units || existing.invoiceVersion !== invoiceVersion)) {
      return res.status(409).json({ success: false, error: "Order already has a different invoice amount or version." });
    }
    if (!existing && (pending.size >= 1000 || active >= 4)) {
      return res.status(503).json({ success: false, error: "Invoice service is busy. Try again later." });
    }
    let entry = existing;
    if (!entry) {
      entry = { units, invoiceVersion, finished: false };
      pending.set(orderId, entry);
      active++;
      entry.promise = (async () => {
        entry.stage = "sdk-loading";
        const library = sdk || require("verusid-ts-client");
        const { primitives, VerusIdInterface } = library;
        entry.stage = "sdk-capabilities";
        if (invoiceVersion === 4 && (!primitives.CompactXAddressObject?.fromAddress ||
            !primitives.VERUSPAY_VERSION_4 || !primitives.VerusPayInvoice.fromQrString)) {
          throw new Error("Installed SDK does not support tagged v4 invoices");
        }
        entry.stage = "recipient-validation";
        const verus = client || new VerusIdInterface(env.CHAIN, env.API, { timeout: 15000 });
        const recipient = primitives.fromBase58Check(env.INVOICE_RECIPIENT_IADDRESS);
        if (recipient.version !== 102 || recipient.hash.length !== 20) {
          throw new Error("Invoice recipient must be an identity address");
        }
        entry.stage = "chain-height";
        const height = await verus.getCurrentHeight();
        if (!Number.isSafeInteger(height) || height < 0) throw new Error("Invalid chain height");
        entry.stage = "invoice-details";
        const paymentTag = invoiceVersion === 4 ? primitives.toBase58Check(
          createHash("sha256").update(JSON.stringify([
            "cryptodashboard-premium-order-v1", MAINNET, env.INVOICE_RECIPIENT_IADDRESS, orderId
          ])).digest().subarray(0, 20), 137
        ) : undefined;
        const details = new primitives.VerusPayInvoiceDetails({
          amount: new primitives.BigNumber(units.toString()),
          destination: new primitives.TransferDestination({
            type: primitives.DEST_ID, destinationBytes: recipient.hash
          }),
          requestedcurrencyid: MAINNET,
          expiryheight: new primitives.BigNumber(height + 30),
          ...(paymentTag ? { tag: primitives.CompactXAddressObject.fromAddress(paymentTag) } : {})
        }, invoiceVersion === 4 ? primitives.VERUSPAY_VERSION_4 : primitives.VERUSPAY_VERSION_3);
        details.setFlags({ expires: true, isTagged: invoiceVersion === 4 });
        entry.stage = "invoice-signing";
        const invoice = await verus.createVerusPayInvoice(
          details, env.SIGNING_IADDRESS, env.PRIVATE_KEY, undefined, height, MAINNET
        );
        entry.stage = "invoice-serialization";
        const deepLink = invoice.toWalletDeeplinkUri();
        const qrString = invoice.toQrString();
        const restored = primitives.VerusPayInvoice.fromWalletDeeplinkUri(deepLink);
        if (invoiceVersion === 4) {
          entry.stage = "tag-roundtrip";
          for (const candidate of [restored, primitives.VerusPayInvoice.fromQrString(qrString)]) {
            if (candidate.getVersionNoFlags().toNumber() !== 4 ||
                !candidate.details.isTagged() || candidate.details.tag.toAddress() !== paymentTag ||
                candidate.details.amount.toString() !== units.toString() ||
                candidate.details.destination.getAddressString() !== env.INVOICE_RECIPIENT_IADDRESS ||
                candidate.details.requestedcurrencyid !== MAINNET ||
                !candidate.details.expires() || candidate.details.expiryheight.toNumber() !== height + 30) {
              throw new Error("Tagged invoice serialization mismatch");
            }
          }
        }
        entry.stage = "signature-verification";
        if (!await verus.verifySignedVerusPayInvoice(restored, undefined, MAINNET)) {
          throw new Error("Invoice signature verification failed");
        }
        entry.finished = true;
        entry.expiresAt = now() + lifetime;
        return {
          orderId, amountSatoshis: units.toString(), currencyId: MAINNET,
          recipient: env.INVOICE_RECIPIENT_IADDRESS, signingIdentity: env.SIGNING_IADDRESS,
          expiryHeight: height + 30, deepLink, qrString,
          ...(paymentTag ? { invoiceVersion: 4, paymentTag } : {})
        };
      })().finally(() => { active--; });
    }
    try {
      return res.json({ success: true, data: await entry.promise });
    } catch (error) {
      if (pending.get(orderId) === entry) pending.delete(orderId);
      // Do not log SDK errors: they may contain signing material or RPC credentials.
      console.error("Invoice generation failed at stage:", entry.stage);
      return res.status(502).json({
        success: false, error: "Unable to generate a signed invoice. Try again later.", stage: entry.stage
      });
    }
  });
  return router;
}

module.exports = { createInvoiceRouter, amountUnits };
