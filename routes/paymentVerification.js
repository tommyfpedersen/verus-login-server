const { Transaction, networks, script: bitcoinScript } = require("@bitgo/utxo-lib");

const MAINNET = "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV";
const hashPattern = /^[a-f0-9]{64}$/;

class VerificationError extends Error {
  constructor(stage, message, rpcCode) {
  super(message);
  this.stage = stage;
  if (Number.isSafeInteger(rpcCode)) this.rpcCode = rpcCode;
  }
}

async function rpcResult(rpc, cmd, params) {
  const response = await rpc.request({ cmd, getParams: () => params });
  if (response?.error != null || response?.result == null) {
  throw new VerificationError(cmd, "Blockchain lookup failed", response?.error?.code);
  }
  return response.result;
}

function createBlockReadRpc(apiBaseUrl, fetchImpl = fetch) {
  const base = new URL(apiBaseUrl.endsWith("/") ? apiBaseUrl : `${apiBaseUrl}/`);
  if (!["http:", "https:"].includes(base.protocol)) throw new Error("Invalid blockchain API URL");
  return {
    async request(request) {
      const reference = request.getParams()[0];
      if (!["getblock", "getblockhash", "getblockheader"].includes(request.cmd) ||
          !(typeof reference === "string" && hashPattern.test(reference)) &&
          !(Number.isSafeInteger(reference) && reference >= 0)) {
        throw new VerificationError(request.cmd, "Invalid block lookup");
      }
      const response = await fetchImpl(new URL(`vrsc/blockchain/getblock/${reference}`, base), {
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new VerificationError(request.cmd, "Block REST lookup failed", response.status);
      const payload = await response.json();
      const block = payload?.result;
      if (payload?.error != null || !block || typeof block.hash !== "string" ||
          !hashPattern.test(block.hash) || !Number.isSafeInteger(block.height) || block.height < 0 ||
          (typeof reference === "number" ? block.height !== reference : block.hash !== reference)) {
        throw new VerificationError(request.cmd, "Invalid block REST response");
      }
      return { result: request.cmd === "getblockhash" ? block.hash : block };
    }
  };
}

function matchingOutputs(transaction, invoice, primitives) {
  const tagHash = primitives.fromBase58Check(invoice.details.tag.toAddress()).hash;
  const recipient = primitives.fromBase58Check(invoice.details.destination.getAddressString()).hash;
  const units = BigInt(invoice.details.amount.toString());
  const matches = [];
  for (const [index, output] of transaction.outs.entries()) {
    const chunks = bitcoinScript.decompile(output.script);
    if (!chunks || chunks.length !== 4 || !Buffer.isBuffer(chunks[0]) ||
        chunks[1] !== primitives.OPS.OP_CHECKCRYPTOCONDITION ||
        !Buffer.isBuffer(chunks[2]) || chunks[3] !== primitives.OPS.OP_DROP) continue;
    const decoded = new primitives.SmartTransactionScript();
    decoded.fromBuffer(output.script);
    const master = decoded.masterOptCC;
    const params = decoded.paramsOptCC;
    if (master.version.toNumber() !== 3 || params.version.toNumber() !== 3 ||
        master.evalCode.toNumber() !== 0 || params.evalCode.toNumber() !== 0 ||
        master.m.toNumber() !== 1 || master.n.toNumber() !== 1 ||
        params.m.toNumber() !== 1 || params.n.toNumber() !== 1 ||
        master.vData.length || params.vData.length ||
        master.destinations.length !== 1 || params.destinations.length !== 1) continue;
    const tag = master.destinations[0];
    const destination = params.destinations[0];
    if (!tag.type.eq(primitives.TxDestination.TYPE_INDEX) || !tag.data.toBuffer().equals(tagHash) ||
        !destination.type.eq(primitives.TxDestination.TYPE_ID) ||
        !destination.data.toBuffer().equals(recipient)) continue;
    if (!Number.isSafeInteger(output.value) || output.value < 0) throw new Error("Invalid transaction amount");
    if (BigInt(output.value) === units) matches.push(index);
  }
  return matches;
}

async function verifyInvoiceTransaction({ verus, primitives, invoiceDeepLink, txid, recipient, signer, blockRpc }) {
  const invoice = primitives.VerusPayInvoice.fromWalletDeeplinkUri(invoiceDeepLink);
  if (!invoice.isSigned() || invoice.getVersionNoFlags().toNumber() !== 4 ||
      !invoice.details.isTagged() || !invoice.details.isValid() ||
      invoice.system_id !== MAINNET || invoice.signing_id !== signer ||
      invoice.details.requestedcurrencyid !== MAINNET ||
      invoice.details.acceptsAnyAmount() || invoice.details.acceptsAnyDestination() ||
      invoice.details.acceptsConversion() || invoice.details.acceptsNonVerusSystems() ||
      invoice.details.excludesVerusBlockchain() || invoice.details.isTestnet() ||
      !invoice.details.expires() || invoice.details.destination.getAddressString() !== recipient ||
      !/^[1-9]\d*$/.test(invoice.details.amount.toString())) {
    throw new Error("Unsupported signed invoice");
  }
  if (!await verus.verifySignedVerusPayInvoice(invoice, undefined, MAINNET)) {
    throw new Error("Invalid invoice signature");
  }
  const signature = await verus.getSignatureInfo(invoice.signing_id, invoice.signature.signature, MAINNET);
  const startHeight = signature.height;
  const expiryHeight = invoice.details.expiryheight.toNumber();
  if (!Number.isSafeInteger(startHeight) || startHeight < 0 ||
      !Number.isSafeInteger(expiryHeight) || expiryHeight <= startHeight) {
    throw new Error("Invalid invoice height range");
  }
  const rpc = verus.interface;
  const chainInfo = await rpcResult(rpc, "getinfo", []);
  if (chainInfo.chainid !== MAINNET) throw new Error("Verifier RPC is not VRSC mainnet");
  const observedTip = await rpcResult(rpc, "getbestblockhash", []);
  if (typeof observedTip !== "string" || !hashPattern.test(observedTip)) throw new Error("Invalid chain tip");
  async function finish(data) {
    if (await rpcResult(rpc, "getbestblockhash", []) !== observedTip) {
      throw new VerificationError("chain-snapshot", "Chain changed during verification; retry");
    }
    return { txid, readOnly: true, premiumActivated: false, observedTip, ...data };
  }
  const response = await rpc.request({ cmd: "getrawtransaction", getParams: () => [txid, 1] });
  if (response?.error?.code === -5) return finish({ status: "not_found", confirmations: 0, outputIndexes: [] });
  const raw = response?.result;
  if (response?.error != null || !raw || typeof raw.hex !== "string" ||
      !/^(?:[a-f0-9]{2})+$/i.test(raw.hex) || raw.hex.length > 4000000 ||
      raw.txid !== txid || !Number.isSafeInteger(raw.confirmations ?? 0)) {
    throw new VerificationError("transaction-response", "Invalid transaction response", response?.error?.code);
  }
  const transaction = Transaction.fromHex(raw.hex, networks.verus);
  if (transaction.getId() !== txid) throw new Error("Transaction hash does not match raw bytes");
  const outputIndexes = matchingOutputs(transaction, invoice, primitives);
  const mismatch = outputIndexes.length === 1 ? null : outputIndexes.length ? "ambiguous" : "not_matched";
  if (!raw.blockhash) {
    if ((raw.confirmations ?? 0) !== 0) throw new Error("Confirmed transaction has no block");
    return finish({ status: mismatch || "matched_unconfirmed", confirmations: 0, outputIndexes });
  }
  if (!hashPattern.test(raw.blockhash)) throw new Error("Invalid block hash");
  const block = await rpcResult(blockRpc || rpc, "getblock", [raw.blockhash, 1]);
  if (block.hash !== raw.blockhash || !Number.isSafeInteger(block.height) || block.height < 0 ||
      !Array.isArray(block.tx) || !block.tx.some(transaction =>
        typeof transaction === "string" ? transaction === txid :
          transaction != null && typeof transaction === "object" &&
          !Array.isArray(transaction) && transaction.txid === txid)) {
    throw new VerificationError("block-validation", "Invalid containing block");
  }
  const canonicalHash = await rpcResult(blockRpc || rpc, "getblockhash", [block.height]);
  if (canonicalHash !== raw.blockhash || raw.confirmations < 0) {
    return finish({ status: mismatch || "orphaned", confirmations: 0, outputIndexes });
  }
  const tip = await rpcResult(blockRpc || rpc, "getblockheader", [observedTip, true]);
  if (tip.hash !== observedTip || !Number.isSafeInteger(tip.height) || tip.height < block.height) {
    throw new VerificationError("tip-validation", "Invalid chain height");
  }
  const confirmations = tip.height - block.height + 1;
  const status = mismatch || (block.height < startHeight ? "before_invoice" :
    block.height > expiryHeight ? "expired" : "matched_confirmed");
  return finish({ status, confirmations, outputIndexes, blockHeight: block.height, blockHash: block.hash });
}

module.exports = { verifyInvoiceTransaction, VerificationError, createBlockReadRpc };
