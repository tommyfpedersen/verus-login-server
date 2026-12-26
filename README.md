## Introduction

A nodejs express login server for Verus which allow users to login to websites using VerusId login. Works well together with Verus Web Login -> https://github.com/tommyfpedersen/verus-web-login

This project is based on monkins1010 https://github.com/monkins1010/verusid-login-template.

## Requirements

1. Access to a running Verus Node e.g (testnet) https://api.verustest.net, (mainnet) https://api.verus.services or your own - find more information here: https://verus.io/wallet.

2. A VerusId for signing - can be created in Verus Desktop App or Verus CLI - find more information here: https://verus.io/wallet.

3. The private key (WIF) of the R address that holds above VerusId

4. To make a valid login with mobile phone the Verus Login Server needs to be deployed on a public server or tunneled locally with port forward (visual code) or use grok for complete access. Localhost will not work.

## Important notes:

1. Change the name of the .env.example file to .env and update the values to your
   - Login servers Identity,
   - Private Key,
   - Change JWT secret (Use at least 32 random characters)
   - Changes your servers endpoint.

2. Make sure you do not upload your Private key to Github.

3. This project uses https://github.com/VerusCoin/BitGoJS, which is not the same as https://github.com/BitGo/BitGoJS.

4. You need to use YARN since NPM install will give a dependency 404 error using https://github.com/VerusCoin/BitGoJS - may be fixed later on.

## How to run

node index.js

## VerusPay invoice signing

`POST /invoices` is a server-to-server endpoint for the dashboard. It uses the
existing `SIGNING_IADDRESS` and `PRIVATE_KEY`; no private key is returned. Existing
login endpoints are unchanged.

Deploy this folder as its own application (it is CommonJS, unlike the dashboard).
Run `yarn install --frozen-lockfile`, then `yarn test`, and restart `node index.js`.
The SDK and invoice primitives are pinned in the updated manifest and lockfile.

Set these values in the login server's private `.env`:

- `CHAIN=VRSC` and `CHAIN_IADDRESS=i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV`.
- `API`: the existing mainnet RPC service used by the SDK.
- `SIGNING_IADDRESS` and `PRIVATE_KEY`: the existing mainnet login signer.
- `INVOICE_RECIPIENT_IADDRESS`: the receiving VerusID's i-address. This can be
  different from the signer; its spending key is not needed.
- `INVOICE_SERVICE_TOKEN`: a new random service credential of at least 32 bytes.
  Generate it with `openssl rand -hex 32`; keep it only on the dashboard backend
  and login server, never in browser code.
- `INVOICE_MIN_VRSC` and `INVOICE_MAX_VRSC`: positive VRSC decimal strings defining
  allowed amounts. Choose limits appropriate to your checkout pricing.

The dashboard backend sends over HTTPS:

```http
POST /invoices
Authorization: Bearer <INVOICE_SERVICE_TOKEN>
Content-Type: application/json

{"orderId":"unique-dashboard-order-id","amountVrsc":"14.12345678"}
```

Amounts must be strings with at most eight decimals. The client cannot override
the recipient, signer, currency or expiry. The response is
`{success:true,data:{orderId,amountSatoshis,currencyId,recipient,signingIdentity,expiryHeight,deepLink,qrString}}`.
Render `qrString` as the QR payload and use `deepLink` for the wallet link.
Invoices expire at the current height plus 30 blocks, not a guaranteed 30 minutes.
The generated invoice is round-tripped through the SDK and its signature verified
before returning it.

Opt in to tagged **v4** invoices by adding `"invoiceVersion":4` to the request.
The service derives a deterministic X-address tag from the mainnet chain,
configured recipient and order ID, embeds it in the signed invoice, and returns
`invoiceVersion:4` and `paymentTag` alongside the existing fields. The tag must
survive both wallet-deep-link and QR deserialization, with unchanged amount,
recipient, currency and expiry; otherwise generation fails. Reusing an order ID
with a different version returns 409. The default remains untagged v3.

A tag makes an order reference available for a compatible wallet to put into
the transaction's `vdxftag`. It does **not** prove that a wallet actually does so,
nor verify a payment. Confirm wallet compatibility and inspect a real tagged
transaction before enabling checkout. Never fall back to amount/time matching
when a tag is absent.

Repeated order IDs with the same amount share the same result for up to 30
minutes within one process; different amounts return HTTP 409. This bounded
in-memory deduplication does not survive restart or coordinate replicas. The
dashboard must persist orders and returned invoices before displaying them, and
must not treat this endpoint as a durable order store. At most four invoice
generations run concurrently. RPC requests have a 15-second timeout.

Keep this endpoint behind HTTPS and preferably restrict it to your dashboard
server at the reverse proxy. Missing configuration returns 503, invalid
authentication 401, invalid input 400, and signing/verification failures 502.
SDK errors are not logged verbatim because they can contain credentials.
Generation errors include a safe `stage` field (and log only that stage) to
distinguish SDK loading/capabilities, recipient validation, chain-height lookup,
invoice construction/signing/serialization, tag round-trip and signature
verification failures. No SDK exception text or invoice payload is exposed.
If tagged invoices fail at `sdk-capabilities`, deploy the manifest and lockfile
as well as the routes and run `yarn install --frozen-lockfile` before restarting.

This implements legacy VerusPay v3 and opt-in tagged v4 invoices; the SDK also
offers newer generic request APIs. **It does not implement payment matching or
subscription activation.** Do not
activate premium from amount/recipient/time matching alone. Verify compatibility
with your Verus Mobile version and establish unique payment matching before
enabling real checkout. No live payment or signing key was used in local tests.

## Read-only invoice transaction verification

`POST /invoices/verify-transaction` uses the same service bearer credential and
accepts only `{txid,invoiceDeepLink}`. It verifies the signed tagged v4 invoice
against the configured mainnet signer and recipient, then reads VRSC mainnet
through the existing SDK/RPC endpoint. No signing key is needed for this route.
The dashboard supplies the private invoice from its owner-bound order record.
The RPC endpoint must allow `getinfo`, `getbestblockhash`, verbose
`getrawtransaction`, `getblock`, `getblockhash`, `getblockheader` and the existing
identity-signature verification lookups.
Verification failures expose only a safe `stage` and, when available, a numeric
`rpcCode`. These distinguish missing/failed RPC methods from block validation
and chain-snapshot changes without exposing the upstream error text, invoice
or credentials.

If the signing SDK's JSON-RPC endpoint lacks block methods, set
`INVOICE_BLOCKCHAIN_API_BASE_URL` in the login server to the same REST API base
URL used by the dashboard's `API_BASE_URL`. The verifier explicitly uses
`vrsc/blockchain/getblock/<hash-or-height>` for containing blocks, the canonical
block at a height, and the sampled tip's height. It validates returned hashes
and heights and still checks the tip before and after verification through the
SDK. This is a configured transport, not a fallback after a failed check; REST
failures remain errors. Leave it unset when the SDK endpoint supports all block
methods. No new invoice or payment is needed when changing this configuration.
Block membership accepts either transaction-ID strings (verbose JSON-RPC
blocks) or decoded transaction objects with an exact `txid` (dashboard REST
blocks); neither representation bypasses membership or canonical-chain checks.

The response reports `readOnly:true`, `premiumActivated:false`, transaction ID,
status, matching output indexes, sampled chain tip and current confirmations.
Only one direct native identity output with the exact signed amount and X-tag
can match. Canonical block membership, invoice signature height and expiry
height are checked. Missing, unconfirmed, unmatched, ambiguous, orphaned,
premature and expired results do not mean paid. Malformed data or a changing
chain tip fails explicitly with 503; no SDK errors or private invoices are
logged. The route shares the four-request service concurrency ceiling and does
not broadcast, claim outputs, update orders or activate subscriptions.

## Session verification

`GET /verify-session` accepts a bearer token and returns the signed Verus identity
and name. Invalid or expired tokens return HTTP 401. Deploy the login server
before updating collections. Existing tokens issued before names were included
in the signature require users to sign in again.

Collections verifies each highscore submission with this endpoint and uses the
verified name rather than a browser-supplied name. Existing scores were not
verified retrospectively; an existing score with a matching name is associated
with the first authenticated identity to submit that name. Authentication alone
does not validate game scores.
