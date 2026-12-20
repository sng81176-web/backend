const express = require("express");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const { Prisma } = require("@prisma/client");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { logAudit } = require("../../utils/auditLogger");

const router = express.Router();

const uploadDir = path.join(process.cwd(), "uploads", "offer-letters");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const safe = `${Date.now()}-${Math.round(Math.random() * 1e6)}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    cb(null, safe);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 },
});

function parseDecimal(val, fallback = 0) {
  if (val === "" || val === null || val === undefined) return new Prisma.Decimal(fallback);
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return new Prisma.Decimal(fallback);
  return new Prisma.Decimal(num.toFixed(2));
}

function serializeOffer(o) {
  if (!o) return null;
  return {
    ...o,
    _id: o.id,
    monthlySalary: o.monthlySalary !== null && o.monthlySalary !== undefined ? Number(o.monthlySalary) : 0,
    annualCTC: o.annualCTC !== null && o.annualCTC !== undefined ? Number(o.annualCTC) : 0,
  };
}

// ── Public Candidate Endpoints ───────────────────────────────────────────────
router.get("/public/:token", async (req, res, next) => {
  try {
    const offer = await prisma.offerLetter.findFirst({
      where: { publicToken: req.params.token, deletedAt: null },
    });
    if (!offer) return res.status(404).json({ success: false, message: "Offer letter not found or link expired." });
    res.json({ success: true, offerLetter: serializeOffer(offer), data: serializeOffer(offer) });
  } catch (err) {
    next(err);
  }
});

router.post("/public/:token/accept", async (req, res, next) => {
  try {
    const offer = await prisma.offerLetter.findFirst({
      where: { publicToken: req.params.token, deletedAt: null },
    });
    if (!offer) return res.status(404).json({ success: false, message: "Offer letter not found." });
    if (offer.status === "REVOKED") return res.status(400).json({ success: false, message: "This offer letter has been revoked." });

    const updated = await prisma.offerLetter.update({
      where: { id: offer.id },
      data: {
        status: "ACCEPTED",
        candidateSignature: req.body.signature || req.body.candidateSignature || offer.candidateName,
        acceptedAt: new Date(),
      },
    });
    res.json({ success: true, offerLetter: serializeOffer(updated), data: serializeOffer(updated) });
  } catch (err) {
    next(err);
  }
});

router.post("/public/:token/reject", async (req, res, next) => {
  try {
    const offer = await prisma.offerLetter.findFirst({
      where: { publicToken: req.params.token, deletedAt: null },
    });
    if (!offer) return res.status(404).json({ success: false, message: "Offer letter not found." });

    const updated = await prisma.offerLetter.update({
      where: { id: offer.id },
      data: {
        status: "REJECTED",
        rejectedAt: new Date(),
        rejectionReason: req.body.reason || req.body.rejectionReason || null,
      },
    });
    res.json({ success: true, offerLetter: serializeOffer(updated), data: serializeOffer(updated) });
  } catch (err) {
    next(err);
  }
});

// ── Protected Admin Endpoints ────────────────────────────────────────────────
router.use(requireAuth);

router.get("/", async (req, res, next) => {
  try {
    const search = (req.query.search || "").trim();
    const status = req.query.status;
    const where = {
      deletedAt: null,
      ...(status && status !== "ALL" ? { status } : {}),
      ...(search
        ? {
            OR: [
              { candidateName: { contains: search, mode: "insensitive" } },
              { offerLetterNumber: { contains: search, mode: "insensitive" } },
              { designation: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const items = await prisma.offerLetter.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: {
        employee: { select: { id: true, employeeCode: true, fullName: true, designation: true } },
      },
    });

    const serialized = items.map(serializeOffer);
    res.json({ success: true, offerLetters: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const offer = await prisma.offerLetter.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: { employee: { select: { id: true, employeeCode: true, fullName: true, designation: true } } },
    });
    if (!offer) return res.status(404).json({ success: false, message: "Offer letter not found." });
    const serialized = serializeOffer(offer);
    res.json({ success: true, offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.post("/", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const candidateName = (req.body.candidateName || req.body.employeeName || "").trim();
    const designation = (req.body.designation || "").trim();
    if (!candidateName || !designation) {
      return res.status(400).json({ success: false, message: "Employee/Candidate name and designation are required." });
    }

    const year = new Date().getFullYear();
    const count = await prisma.offerLetter.count();
    const offerLetterNumber = `OL-${year}-${String(count + 1).padStart(4, "0")}`;
    const publicToken = crypto.randomBytes(24).toString("hex");

    const monthlyVal = Number(req.body.monthlySalary || 0);
    const annualVal = req.body.annualCTC !== undefined && req.body.annualCTC !== ""
      ? Number(req.body.annualCTC)
      : monthlyVal * 12;

    const offer = await prisma.offerLetter.create({
      data: {
        offerLetterNumber,
        employeeId: req.body.employeeId || null,
        companyName: (req.body.companyName || "ARU Home Solutions").trim(),
        companyAddress: req.body.companyAddress || null,
        candidateName,
        email: req.body.email || null,
        mobile: req.body.mobile || null,
        designation,
        department: req.body.department || "Design & Architecture",
        joiningDate: req.body.joiningDate ? new Date(req.body.joiningDate) : null,
        offerLetterDate: req.body.offerLetterDate ? new Date(req.body.offerLetterDate) : new Date(),
        monthlySalary: parseDecimal(monthlyVal, 0),
        salaryInWords: req.body.salaryInWords || null,
        annualCTC: parseDecimal(annualVal, 0),
        workingHours: req.body.workingHours || "10:00 AM to 7:00 PM",
        reportingTime: req.body.reportingTime || "9:45 AM",
        weeklyOff: req.body.weeklyOff || "1 Weekly Off (6 Days Working)",
        noticePeriod: req.body.noticePeriod || "45 Days",
        employmentCommitment: req.body.employmentCommitment || "One Year",
        employmentType: req.body.employmentType || "Full Time",
        reportingManager: req.body.reportingManager || "Management",
        workLocation: req.body.workLocation || "Office / Site",
        probationPeriod: req.body.probationPeriod || "3 Months",
        rulesAndRegulations: Array.isArray(req.body.rulesAndRegulations) ? req.body.rulesAndRegulations : null,
        additionalTerms: req.body.additionalTerms || null,
        companyLogo: req.body.companyLogo || null,
        authorizedSignatoryName: req.body.authorizedSignatoryName || null,
        authorizedSignatoryDesignation: req.body.authorizedSignatoryDesignation || null,
        authorizedSignature: req.body.authorizedSignature || null,
        companySeal: req.body.companySeal || null,
        publicToken,
        status: req.body.status || "DRAFT",
        createdBy: req.user?.fullName || req.user?.email || "Admin",
      },
    });

    await logAudit({ userId: req.user.id, action: "CREATE_OFFER_LETTER", entityType: "OfferLetter", entityId: offer.id });
    const serialized = serializeOffer(offer);
    res.status(201).json({ success: true, offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.put("/:id", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const existing = await prisma.offerLetter.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Offer letter not found." });

    const data = {};
    const strFields = [
      "companyName",
      "companyAddress",
      "candidateName",
      "email",
      "mobile",
      "designation",
      "department",
      "salaryInWords",
      "workingHours",
      "reportingTime",
      "weeklyOff",
      "noticePeriod",
      "employmentCommitment",
      "employmentType",
      "reportingManager",
      "workLocation",
      "probationPeriod",
      "additionalTerms",
      "companyLogo",
      "authorizedSignatoryName",
      "authorizedSignatoryDesignation",
      "authorizedSignature",
      "companySeal",
      "status",
    ];
    for (const f of strFields) {
      if (req.body[f] !== undefined) data[f] = req.body[f] === "" ? null : req.body[f];
    }
    if (req.body.employeeId !== undefined) data.employeeId = req.body.employeeId || null;
    if (req.body.joiningDate !== undefined) data.joiningDate = req.body.joiningDate ? new Date(req.body.joiningDate) : null;
    if (req.body.offerLetterDate !== undefined) data.offerLetterDate = req.body.offerLetterDate ? new Date(req.body.offerLetterDate) : new Date();
    if (req.body.monthlySalary !== undefined) data.monthlySalary = parseDecimal(req.body.monthlySalary, 0);
    if (req.body.annualCTC !== undefined) data.annualCTC = parseDecimal(req.body.annualCTC, 0);
    if (req.body.rulesAndRegulations !== undefined) {
      data.rulesAndRegulations = Array.isArray(req.body.rulesAndRegulations) ? req.body.rulesAndRegulations : null;
    }

    const updated = await prisma.offerLetter.update({
      where: { id: req.params.id },
      data,
    });

    await logAudit({ userId: req.user.id, action: "UPDATE_OFFER_LETTER", entityType: "OfferLetter", entityId: updated.id });
    const serialized = serializeOffer(updated);
    res.json({ success: true, offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.delete("/:id", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    await prisma.offerLetter.update({
      where: { id: req.params.id },
      data: { deletedAt: new Date() },
    });
    await logAudit({ userId: req.user.id, action: "DELETE_OFFER_LETTER", entityType: "OfferLetter", entityId: req.params.id });
    res.json({ success: true, message: "Offer letter deleted." });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/sync-pdf", upload.single("pdf"), async (req, res, next) => {
  try {
    const existing = await prisma.offerLetter.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Offer letter not found." });

    const pdfUrl = req.file ? `/uploads/offer-letters/${req.file.filename}` : existing.pdfUrl;
    const updated = await prisma.offerLetter.update({
      where: { id: req.params.id },
      data: {
        pdfUrl,
        status: existing.status === "DRAFT" ? "GENERATED" : existing.status,
      },
    });
    const serialized = serializeOffer(updated);
    res.json({ success: true, message: "Offer Letter PDF saved.", offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/upload-signed", upload.single("file"), async (req, res, next) => {
  try {
    const existing = await prisma.offerLetter.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Offer letter not found." });
    if (!req.file) return res.status(400).json({ success: false, message: "Signed offer letter file is required." });

    const signedPdfUrl = `/uploads/offer-letters/${req.file.filename}`;
    const updated = await prisma.offerLetter.update({
      where: { id: req.params.id },
      data: {
        signedPdfUrl,
        status: "ACCEPTED",
        acceptedAt: existing.acceptedAt || new Date(),
      },
    });
    await logAudit({ userId: req.user.id, action: "UPLOAD_SIGNED_OFFER_LETTER", entityType: "OfferLetter", entityId: updated.id });
    const serialized = serializeOffer(updated);
    res.json({ success: true, message: "Signed offer letter uploaded.", offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/release", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const updated = await prisma.offerLetter.update({
      where: { id: req.params.id },
      data: { status: "GENERATED" },
    });
    const serialized = serializeOffer(updated);
    res.json({ success: true, offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/revoke", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    const updated = await prisma.offerLetter.update({
      where: { id: req.params.id },
      data: { status: "REVOKED" },
    });
    const serialized = serializeOffer(updated);
    res.json({ success: true, offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id/status", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const allowed = ["DRAFT", "GENERATED", "SENT", "ACCEPTED", "REJECTED", "REVOKED"];
    if (!allowed.includes(req.body.status)) {
      return res.status(400).json({ success: false, message: "Invalid offer letter status." });
    }
    const updated = await prisma.offerLetter.update({
      where: { id: req.params.id },
      data: {
        status: req.body.status,
        ...(req.body.status === "ACCEPTED" ? { acceptedAt: new Date() } : {}),
        ...(req.body.status === "REJECTED" ? { rejectedAt: new Date() } : {}),
      },
    });
    const serialized = serializeOffer(updated);
    res.json({ success: true, offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/send-email", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const offer = await prisma.offerLetter.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!offer) return res.status(404).json({ success: false, message: "Offer letter not found." });

    let emailSent = false;
    let emailNote = "Offer marked as SENT.";

    if (offer.email && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      const nodemailer = require("nodemailer");
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });

      const attachments = [];
      if (req.body.pdfBase64) {
        attachments.push({
          filename: `Offer_Letter_${offer.offerLetterNumber}_${offer.candidateName.replace(/\s+/g, "_")}.pdf`,
          content: Buffer.from(req.body.pdfBase64, "base64"),
          contentType: "application/pdf",
        });
      }

      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: offer.email,
        subject: `Offer Letter & Employment Terms - ${offer.companyName} (${offer.offerLetterNumber})`,
        text: `Dear ${offer.candidateName},\n\nPlease find attached your Offer Letter & Employment Terms from ${offer.companyName} for the position of ${offer.designation}.\n\nRegards,\n${offer.companyName}`,
        attachments,
      });
      emailSent = true;
      emailNote = `Offer letter emailed to ${offer.email}.`;
    } else if (!offer.email) {
      emailNote = "Candidate email is not set; marked as SENT in system.";
    } else {
      emailNote = "SMTP not configured; offer marked as SENT in system.";
    }

    const updated = await prisma.offerLetter.update({
      where: { id: offer.id },
      data: { status: "SENT" },
    });

    await logAudit({ userId: req.user.id, action: "SEND_OFFER_LETTER", entityType: "OfferLetter", entityId: offer.id });
    const serialized = serializeOffer(updated);
    res.json({ success: true, emailSent, message: emailNote, offerLetter: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
