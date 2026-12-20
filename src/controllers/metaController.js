const jwt = require("jsonwebtoken");
const SocialAccount = require("../models/SocialAccount");
const metaLeadService = require("../services/metaLeadService");
const { encryptToken, decryptToken } = require("../utils/tokenCrypto");

const getGraphVersion = () => process.env.META_GRAPH_API_VERSION || "v20.0";

/**
 * GET /api/webhooks/meta
 * Meta Webhook Verification Challenge
 */
exports.verifyMetaWebhook = (req, res) => {
  const mode = String(
    req.query["hub.mode"] ?? req.query.hub?.mode ?? "",
  ).trim();
  const token = String(
    req.query["hub.verify_token"] ?? req.query.hub?.verify_token ?? "",
  ).trim();
  const challenge =
    req.query["hub.challenge"] ?? req.query.hub?.challenge ?? "";
  const expectedToken = String(process.env.META_VERIFY_TOKEN || "").trim();

  if (!expectedToken) {
    console.error(
      "❌ [MetaWebhook] META_VERIFY_TOKEN is not set in environment.",
    );
    return res.sendStatus(403);
  }

  if (mode === "subscribe" && token === expectedToken) {
    console.log("✅ [MetaWebhook] Verification succeeded.");
    return res.type("text/plain").status(200).send(String(challenge));
  }

  console.warn(
    "⚠️ [MetaWebhook] Verification failed: invalid verify_token or mode.",
  );
  return res.sendStatus(403);
};

/**
 * POST /api/webhooks/meta
 * Receive Meta Lead Ads (Facebook & Instagram) webhook notifications
 */
exports.handleMetaWebhook = async (req, res) => {
  const signature = req.headers["x-hub-signature-256"];
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));

  if (!metaLeadService.verifyMetaSignature(rawBody, signature)) {
    console.warn(
      "⚠️ [MetaWebhook] Invalid X-Hub-Signature-256 signature rejected.",
    );
    return res
      .status(401)
      .json({ success: false, message: "Invalid webhook signature" });
  }

  const body = req.body;
  if (!body || !["page", "instagram"].includes(body.object)) {
    return res.type("text/plain").status(200).send("IGNORED");
  }

  // Acknowledge Meta immediately (<5s requirement) and process leadgen events asynchronously
  res.type("text/plain").status(200).send("EVENT_RECEIVED");

  const io = req.app.get("io");
  const entries = Array.isArray(body.entry) ? body.entry : [];

  setImmediate(async () => {
    for (const entry of entries) {
      const pageId = entry.id;
      const changes = Array.isArray(entry.changes) ? entry.changes : [];

      for (const change of changes) {
        if (change.field !== "leadgen") continue;
        const val = change.value || {};
        const leadgenId = val.leadgen_id;
        const formId = val.form_id;

        try {
          const result = await metaLeadService.processLeadgenEvent(
            { leadgenId, pageId: val.page_id || pageId, formId },
            io,
          );
          if (result.duplicate) {
            console.log(
              `ℹ️ [MetaWebhook] Duplicate leadgen_id=${leadgenId} skipped.`,
            );
          } else if (!result.skipped) {
            console.log(
              `✅ [MetaWebhook] Imported ${result.lead.leadSource} lead ${result.lead.leadNumber} (metaLeadId=${leadgenId})`,
            );
          }
        } catch (err) {
          console.error(
            `❌ [MetaWebhook] Failed processing leadgen_id=${leadgenId}:`,
            err.message,
          );
          if (pageId) {
            await SocialAccount.updateMany(
              { pageId: String(pageId) },
              {
                $set: {
                  lastError: err.message,
                  status: err.metaError?.code === 190 ? "EXPIRED" : "CONNECTED",
                },
              },
            ).catch(() => {});
          }
        }
      }
    }
  });
};

/**
 * GET /api/crm/meta/oauth-url
 * Generate Meta OAuth URL for connecting Facebook Pages & Instagram Business accounts
 */
exports.getMetaOAuthUrl = (req, res) => {
  const appId = String(process.env.META_APP_ID || "").trim();
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.get("host");
  const redirectUri =
    String(process.env.META_REDIRECT_URI || "").trim() ||
    (host ? `${proto}://${host}/api/crm/meta/oauth-callback` : "");

  if (!appId) {
    return res.status(400).json({
      success: false,
      message: "META_APP_ID is missing in Render Environment Variables.",
    });
  }
  if (!redirectUri) {
    return res.status(400).json({
      success: false,
      message: "META_REDIRECT_URI could not be resolved.",
    });
  }

  const jwtSecret =
    process.env.JWT_SECRET ||
    (process.env.NODE_ENV !== "production"
      ? "dev-only-meta-oauth-state-secret"
      : "");
  if (!jwtSecret) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Server JWT_SECRET is not configured.",
      });
  }

  const stateToken = jwt.sign(
    {
      ownerUserId: String(req.user._id),
      ts: Date.now(),
    },
    jwtSecret,
    { expiresIn: "15m" },
  );

  const scopes = [
    "pages_show_list",
    "pages_read_engagement",
    "leads_retrieval",
    "pages_manage_metadata",
    "instagram_basic",
    "business_management",
  ].join(",");

  const version = getGraphVersion();
  const authUrl =
    `https://www.facebook.com/${version}/dialog/oauth` +
    `?client_id=${encodeURIComponent(appId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&state=${encodeURIComponent(stateToken)}` +
    `&scope=${encodeURIComponent(scopes)}` +
    `&response_type=code`;

  res.status(200).json({
    success: true,
    authUrl,
  });
};

/**
 * GET /api/crm/meta/oauth-callback
 * Handle Meta OAuth redirect, exchange token, fetch Pages + linked IG accounts, encrypt & save
 */
exports.handleMetaOAuthCallback = async (req, res) => {
  const frontendBase =
    process.env.ADMIN_WEB_URL || "https://alteraadmin.vercel.app";
  const {
    code,
    state,
    error: oauthError,
    error_description: oauthErrorDesc,
  } = req.query;

  const redirectWithStatus = (status, message) => {
    if (req.query.format === "json") {
      return res.status(status === "success" ? 200 : 400).json({
        success: status === "success",
        message,
      });
    }
    return res.redirect(
      `${frontendBase}/crm?meta_status=${encodeURIComponent(status)}&meta_msg=${encodeURIComponent(message)}`,
    );
  };

  if (oauthError) {
    return redirectWithStatus("error", oauthErrorDesc || oauthError);
  }
  if (!code || !state) {
    return redirectWithStatus("error", "Missing OAuth code or state.");
  }

  try {
    const jwtSecret =
      process.env.JWT_SECRET ||
      (process.env.NODE_ENV !== "production"
        ? "dev-only-meta-oauth-state-secret"
        : "");
    if (!jwtSecret) {
      return redirectWithStatus(
        "error",
        "Server JWT_SECRET is not configured.",
      );
    }
    const decoded = jwt.verify(state, jwtSecret);
    const ownerUserId = decoded.ownerUserId;

    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    const redirectUri = process.env.META_REDIRECT_URI;
    const version = getGraphVersion();

    if (!appId || !appSecret || !redirectUri) {
      return redirectWithStatus(
        "error",
        "Meta App credentials are not configured on the server.",
      );
    }

    // 1. Exchange code for short-lived user token
    const tokenUrl =
      `https://graph.facebook.com/${version}/oauth/access_token` +
      `?client_id=${encodeURIComponent(appId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&client_secret=${encodeURIComponent(appSecret)}` +
      `&code=${encodeURIComponent(code)}`;
    const shortRes = await metaLeadService.fetchMetaGraphJson(tokenUrl);

    // 2. Exchange for long-lived user token (~60 days)
    const longUrl =
      `https://graph.facebook.com/${version}/oauth/access_token` +
      `?grant_type=fb_exchange_token` +
      `&client_id=${encodeURIComponent(appId)}` +
      `&client_secret=${encodeURIComponent(appSecret)}` +
      `&fb_exchange_token=${encodeURIComponent(shortRes.access_token)}`;
    const longRes = await metaLeadService
      .fetchMetaGraphJson(longUrl)
      .catch(() => shortRes);
    const userAccessToken = longRes.access_token || shortRes.access_token;
    const expiresInSec = Number(longRes.expires_in || 5184000);
    const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000);

    // 3. Fetch Meta user profile
    const me = await metaLeadService.fetchMetaGraphJson(
      "me?fields=id,name",
      userAccessToken,
    );

    // 4. Fetch authorized Pages & linked Instagram Business Accounts
    const pagesData = await metaLeadService.fetchMetaGraphJson(
      "me/accounts?fields=id,name,access_token,instagram_business_account{id,username}",
      userAccessToken,
    );
    const pages = Array.isArray(pagesData.data) ? pagesData.data : [];

    if (pages.length === 0) {
      return redirectWithStatus(
        "error",
        "No Facebook Pages were authorized for this account.",
      );
    }

    let connectedCount = 0;
    for (const page of pages) {
      if (!page.id || !page.access_token) continue;

      // Subscribe page to leadgen webhook
      let webhookSubscribed = false;
      try {
        const subResp = await fetch(
          `https://graph.facebook.com/${version}/${page.id}/subscribed_apps` +
            `?subscribed_fields=leadgen&access_token=${encodeURIComponent(page.access_token)}`,
          { method: "POST" },
        );
        const subJson = await subResp.json();
        webhookSubscribed = Boolean(subJson?.success);
      } catch (subErr) {
        console.warn(
          `⚠️ [MetaOAuth] Could not subscribe page ${page.id} to leadgen:`,
          subErr.message,
        );
      }

      await SocialAccount.findOneAndUpdate(
        { ownerUserId, pageId: String(page.id) },
        {
          $set: {
            ownerUserId,
            metaUserId: String(me.id || ""),
            metaUserName: String(me.name || ""),
            pageId: String(page.id),
            pageName: String(page.name || "Facebook Page"),
            instagramBusinessAccountId: String(
              page.instagram_business_account?.id || "",
            ),
            instagramUsername: String(
              page.instagram_business_account?.username || "",
            ),
            encryptedPageAccessToken: encryptToken(page.access_token),
            encryptedUserAccessToken: encryptToken(userAccessToken),
            tokenExpiresAt,
            webhookSubscribed,
            status: "CONNECTED",
            lastError: "",
          },
        },
        { upsert: true, new: true },
      );
      connectedCount += 1;
    }

    return redirectWithStatus(
      "success",
      `Connected ${connectedCount} Meta Page(s) successfully.`,
    );
  } catch (err) {
    console.error("❌ [MetaOAuth] Callback error:", err.message);
    return redirectWithStatus(
      "error",
      err.message || "Meta OAuth connection failed.",
    );
  }
};

/**
 * GET /api/crm/meta/accounts
 * List connected Facebook Pages & Instagram Business accounts (tokens never returned)
 */
exports.getConnectedAccounts = async (req, res, next) => {
  try {
    const query =
      req.user.role === "SUPER_ADMIN" ? {} : { ownerUserId: req.user._id };

    const accounts = await SocialAccount.find(query)
      .populate("defaultAssignedEmployee", "name employeeId email")
      .sort({ updatedAt: -1 })
      .lean();

    const envUrl = process.env.META_WEBHOOK_PUBLIC_URL || "";
    res.status(200).json({
      success: true,
      configured: Boolean(
        process.env.META_APP_ID &&
        process.env.META_APP_SECRET &&
        process.env.META_VERIFY_TOKEN,
      ),
      webhookPath: "/api/webhooks/meta",
      webhookUrl: envUrl
        ? `${envUrl.replace(/\/$/, "")}/api/webhooks/meta`
        : "",
      data: accounts,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/crm/meta/accounts/:id
 * Update default assigned employee for incoming Meta leads on this Page
 */
exports.updateConnectedAccount = async (req, res, next) => {
  try {
    const query =
      req.user.role === "SUPER_ADMIN"
        ? { _id: req.params.id }
        : { _id: req.params.id, ownerUserId: req.user._id };

    const account = await SocialAccount.findOneAndUpdate(
      query,
      {
        $set: {
          defaultAssignedEmployee: req.body.defaultAssignedEmployee || null,
        },
      },
      { new: true },
    ).populate("defaultAssignedEmployee", "name employeeId email");

    if (!account) {
      return res
        .status(404)
        .json({ success: false, message: "Connected account not found." });
    }

    res.status(200).json({ success: true, data: account });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/crm/meta/accounts/:id/sync
 * Manually pull recent Instant Form leads from Meta Graph API for a connected Page
 */
exports.syncPageLeads = async (req, res, next) => {
  try {
    const query =
      req.user.role === "SUPER_ADMIN"
        ? { _id: req.params.id }
        : { _id: req.params.id, ownerUserId: req.user._id };

    const account = await SocialAccount.findOne(query).select(
      "+encryptedPageAccessToken",
    );
    if (!account) {
      return res
        .status(404)
        .json({ success: false, message: "Connected account not found." });
    }

    const pageAccessToken = decryptToken(account.encryptedPageAccessToken);
    if (!pageAccessToken) {
      account.status = "EXPIRED";
      await account.save();
      return res.status(401).json({
        success: false,
        message:
          "Page access token is missing or expired. Please reconnect Meta OAuth.",
      });
    }

    const formsRes = await metaLeadService.fetchMetaGraphJson(
      `${account.pageId}/leadgen_forms?fields=id,name,status&limit=25`,
      pageAccessToken,
    );
    const forms = Array.isArray(formsRes.data) ? formsRes.data : [];
    const io = req.app.get("io");

    let imported = 0;
    let duplicates = 0;

    for (const form of forms) {
      const leadsRes = await metaLeadService.fetchMetaGraphJson(
        `${form.id}/leads?fields=id,created_time,field_data,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic&limit=50`,
        pageAccessToken,
      );
      const formLeads = Array.isArray(leadsRes.data) ? leadsRes.data : [];
      for (const leadDetails of formLeads) {
        const result = await metaLeadService.upsertLeadFromMetaPayload(
          {
            leadDetails,
            pageId: account.pageId,
            formId: form.id,
            formName: form.name,
            socialAccount: account,
          },
          io,
        );
        if (result.duplicate) duplicates += 1;
        else if (!result.skipped) imported += 1;
      }
    }

    account.lastSyncedAt = new Date();
    account.lastError = "";
    await account.save();

    res.status(200).json({
      success: true,
      message: `Sync complete: ${imported} new lead(s) imported, ${duplicates} duplicate(s) skipped.`,
      imported,
      duplicates,
    });
  } catch (error) {
    if (error.metaError?.code === 190) {
      await SocialAccount.findByIdAndUpdate(req.params.id, {
        $set: { status: "EXPIRED", lastError: error.message },
      }).catch(() => {});
      return res.status(401).json({
        success: false,
        message:
          "Meta access token expired. Please reauthorize your Facebook/Instagram account.",
      });
    }
    next(error);
  }
};

/**
 * DELETE /api/crm/meta/accounts/:id
 * Disconnect a Facebook Page / Instagram Business account
 */
exports.disconnectAccount = async (req, res, next) => {
  try {
    const query =
      req.user.role === "SUPER_ADMIN"
        ? { _id: req.params.id }
        : { _id: req.params.id, ownerUserId: req.user._id };

    const account = await SocialAccount.findOneAndUpdate(
      query,
      {
        $set: {
          status: "DISCONNECTED",
          encryptedPageAccessToken: "",
          encryptedUserAccessToken: "",
          webhookSubscribed: false,
        },
      },
      { new: true },
    );

    if (!account) {
      return res
        .status(404)
        .json({ success: false, message: "Connected account not found." });
    }

    res.status(200).json({
      success: true,
      message: "Meta Page disconnected.",
      data: account,
    });
  } catch (error) {
    next(error);
  }
};
