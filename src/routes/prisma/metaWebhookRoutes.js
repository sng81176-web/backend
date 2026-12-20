const express = require("express");
const prisma = require("../../config/prisma");

const router = express.Router();

// Meta Webhook Verification (GET)
router.get("/", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token && token === process.env.META_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Meta Lead Ads Webhook Receiver (POST)
router.post("/", async (req, res) => {
  try {
    const entries = req.body?.entry || [];
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const val = change.value || {};
        const metaLeadId = val.leadgen_id;
        if (!metaLeadId) continue;

        const exists = await prisma.lead.findUnique({ where: { metaLeadId: String(metaLeadId) } });
        if (exists) continue;

        const sourceName = val.platform === "instagram" ? "Instagram" : "Facebook";
        const src = await prisma.leadSource.upsert({
          where: { name: sourceName },
          update: {},
          create: { name: sourceName },
        });

        const count = await prisma.lead.count();
        await prisma.lead.create({
          data: {
            leadNumber: `LD-${String(count + 1).padStart(4, "0")}`,
            fullName: val.full_name || "Meta Lead",
            phone: val.phone_number || "Pending",
            email: val.email || null,
            metaLeadId: String(metaLeadId),
            sourceId: src.id,
            status: "NEW",
          },
        });
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error("Meta webhook error:", err.message);
    res.sendStatus(500);
  }
});

module.exports = router;
