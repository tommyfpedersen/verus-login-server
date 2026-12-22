const express = require("express");
const app = express();
const JWT = require("jsonwebtoken");
const { VerusIdInterface, primitives } = require("verusid-ts-client");
const { registeredChallengeIDs } = require("./websocket");
const { randomBytes } = require("crypto");
const { clients } = require("./websocket");

const {
  PRIVATE_KEY,
  SIGNING_IADDRESS,
  CHAIN,
  API,
  CHAIN_IADDRESS,
  JWT_SECRET,
  SERVER_URL,
} = process.env;
const VerusId = new VerusIdInterface(CHAIN, API);

const R_ADDRESS_VERSION = 60;
const I_ADDRESS_VERSION = 102;
const LOGIN_CHALLENGE_TTL_MS = 2 * 60 * 1000;

function generateChallengeID(len = 20) {
  const buf = randomBytes(len);
  const randBuf = Buffer.from(buf);
  const iaddress = primitives.toBase58Check(randBuf, I_ADDRESS_VERSION);
  return iaddress;
}

function normalizeLoginConsentPayload(payload) {
  if (!payload || typeof payload !== "object") return payload;

  const normalized = { ...payload };
  const decision = normalized.decision;

  if (decision && typeof decision === "object") {
    const decisionCopy = { ...decision };

    if (
      decisionCopy.context &&
      typeof decisionCopy.context === "object" &&
      !(decisionCopy.context instanceof primitives.Context)
    ) {
      const kv =
        decisionCopy.context.kv && typeof decisionCopy.context.kv === "object"
          ? decisionCopy.context.kv
          : decisionCopy.context;
      decisionCopy.context = new primitives.Context(kv);
    }

    if (decisionCopy.request && typeof decisionCopy.request === "object") {
      const requestCopy = { ...decisionCopy.request };
      const challenge = requestCopy.challenge;

      if (challenge && typeof challenge === "object") {
        const challengeCopy = { ...challenge };

        if (
          challengeCopy.context &&
          typeof challengeCopy.context === "object" &&
          !(challengeCopy.context instanceof primitives.Context)
        ) {
          const challengeKv =
            challengeCopy.context.kv &&
            typeof challengeCopy.context.kv === "object"
              ? challengeCopy.context.kv
              : challengeCopy.context;
          challengeCopy.context = new primitives.Context(challengeKv);
        }

        requestCopy.challenge = challengeCopy;
      }

      decisionCopy.request = requestCopy;
    }

    normalized.decision = decisionCopy;
  }

  return normalized;
}

module.exports = app.post("/login", async (req, res) => {
  let reply = {
    error: null,
    data: null,
    success: true,
  };

  let challenge_id;
  try {
    challenge_id = generateChallengeID();

    registeredChallengeIDs.add(challenge_id);
    setTimeout(() => registeredChallengeIDs.delete(challenge_id), LOGIN_CHALLENGE_TTL_MS).unref();

    const retval = await VerusId.createLoginConsentRequest(
      SIGNING_IADDRESS,
      new primitives.LoginConsentChallenge({
        challenge_id: challenge_id,
        requested_access: [
          new primitives.RequestedPermission(primitives.IDENTITY_VIEW.vdxfid),
        ],
        redirect_uris: [
          new primitives.RedirectUri(
            `${SERVER_URL}/verusidlogin`,
            primitives.LOGIN_CONSENT_WEBHOOK_VDXF_KEY.vdxfid,
          ),
        ],
        subject: [],
        provisioning_info: [],
        created_at: Number((Date.now() / 1000).toFixed(0)),
      }),
      PRIVATE_KEY,
      null,
      null,
      CHAIN_IADDRESS,
    );
    const verified = await VerusId.verifyLoginConsentRequest(
      primitives.LoginConsentRequest.fromWalletDeeplinkUri(
        retval.toWalletDeeplinkUri(),
      ),
      null,
      CHAIN_IADDRESS,
    );
    if (!verified) throw new Error("Login request signature verification failed");

    reply.data = {
      deepLink: retval.toWalletDeeplinkUri(),
      challengeID: challenge_id,
    };
    return res.status(200).send(reply);
  } catch (e) {
    if (challenge_id) registeredChallengeIDs.delete(challenge_id);
    reply.error = "Unable to create login request";
    reply.success = false;
    console.error("Unable to create login request:", e);
    return res.status(500).send(reply);
  }
});

module.exports = app.post("/verusidlogin", async (req, res) => {
  const data = normalizeLoginConsentPayload(req.body);

  try {
    const loginRequest = new primitives.LoginConsentResponse(data);

    const verifiedLogin =
      await VerusId.verifyLoginConsentResponse(loginRequest);
    console.log("Is login signature Verified? : ", verifiedLogin);

    const challengeID = loginRequest.decision.request.challenge.challenge_id;

    if (!verifiedLogin || registeredChallengeIDs.has(challengeID) === false) {
      res.status(400).send(false);
      return;
    }
    registeredChallengeIDs.delete(challengeID);

    // Check user is allowed to login here if only certain iaddress are allowed to login...

    const { result } = await VerusId.interface.getIdentity(
      loginRequest.signing_id,
    );
    if (typeof result?.friendlyname !== "string" || !result.friendlyname.trim()) {
      throw new Error("Login identity has no friendly name");
    }

    for (const [client] of clients) {
      if (client.readyState === 1 && client.params === challengeID) {
        const accessToken = await JWT.sign(
          { idLoggedIn: loginRequest.signing_id, name: result.friendlyname },
          JWT_SECRET,
          {
            expiresIn: "4h",
          },
        );

        client.send(
          JSON.stringify({
            JWT: accessToken,
            iaddress: loginRequest.signing_id,
            name: result.friendlyname,
          }),
        );
        break; // Exit the loop after sending the message
      }
    }
    console.log("Newlogin: ", loginRequest.signing_id);
    res.send(true);
  } catch (e) {
    console.log("Whoops something went wrong: ", e);
    res
      .status(400)
      .send(e?.message ? e.message : e.error ? e.error.toString() : e);
  }
});

app.get("/verify-session", (req, res) => {
  res.set("Cache-Control", "no-store");
  const match = /^Bearer (\S+)$/i.exec(req.headers.authorization || "");
  if (!match) {
    return res.status(401).json({ success: false, error: "Token required" });
  }
  if (!JWT_SECRET) {
    console.error("JWT_SECRET is not configured");
    return res.status(503).json({ success: false, error: "Session verification unavailable" });
  }

  let payload;
  try {
    payload = JWT.verify(match[1], JWT_SECRET, { algorithms: ["HS256"] });
  } catch (err) {
    if (err instanceof JWT.JsonWebTokenError) {
      return res.status(401).json({ success: false, error: "Invalid or expired token" });
    }
    console.error("Session verification failed:", err);
    return res.status(503).json({ success: false, error: "Session verification unavailable" });
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.idLoggedIn !== "string" ||
    !payload.idLoggedIn.trim() ||
    typeof payload.name !== "string" ||
    !payload.name.trim() ||
    !Number.isFinite(payload.exp)
  ) {
    return res.status(401).json({ success: false, error: "Invalid session claims" });
  }

  return res.json({
    success: true,
    data: { iaddress: payload.idLoggedIn, name: payload.name },
  });
});
