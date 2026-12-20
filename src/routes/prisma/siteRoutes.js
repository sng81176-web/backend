const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { Prisma } = require("@prisma/client");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { parsePagination, buildPageMeta } = require("../../utils/pagination");
const { logAudit } = require("../../utils/auditLogger");

const router = express.Router();
router.use(requireAuth);

const WORK_CATEGORIES = [
  "Civil Work",
  "Electrical",
  "Plumbing",
  "Flooring",
  "Painting",
  "False Ceiling",
  "Modular Kitchen",
  "Furniture Installation",
  "Final Finishing",
];

const SITE_MILESTONES = [
  "Project Start",
  "Design Approval",
  "Material Readiness",
  "Civil Work Completion",
  "Electrical Completion",
  "Plumbing Completion",
  "Flooring Completion",
  "Painting Completion",
  "Furniture Installation",
  "Final Inspection",
  "Project Handover",
];

const siteUploadDir = path.join(__dirname, "../../../uploads/sites");
if (!fs.existsSync(siteUploadDir)) fs.mkdirSync(siteUploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, siteUploadDir),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});

function parseBudget(val) {
  if (val === undefined || val === null || String(val).trim() === "") return null;
  const trimmed = String(val).trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const err = new Error("Invalid project budget");
    err.statusCode = 400;
    throw err;
  }
  return new Prisma.Decimal(trimmed);
}

// ── 1. Site Dashboard Stats ──────────────────────────────────────────────────
router.get("/dashboard", async (_req, res, next) => {
  try {
    const today = new Date();
    const in14Days = new Date();
    in14Days.setDate(today.getDate() + 14);

    const sites = await prisma.site.findMany({
      where: { deletedAt: null, isArchived: false },
      select: { id: true, status: true, overallProgress: true, expectedCompletionDate: true },
    });

    const totalSites = sites.length;
    const activeSites = sites.filter((s) => s.status === "ACTIVE").length;
    const completedSites = sites.filter((s) => s.status === "COMPLETED").length;
    const onHoldSites = sites.filter((s) => s.status === "ON_HOLD").length;
    const delayedSites = sites.filter(
      (s) =>
        s.status === "DELAYED" ||
        (s.status !== "COMPLETED" && s.expectedCompletionDate && new Date(s.expectedCompletionDate) < today)
    ).length;
    const upcomingCompletion = sites.filter(
      (s) =>
        s.status !== "COMPLETED" &&
        s.expectedCompletionDate &&
        new Date(s.expectedCompletionDate) >= today &&
        new Date(s.expectedCompletionDate) <= in14Days
    ).length;
    const avgProgress =
      totalSites > 0 ? Math.round(sites.reduce((sum, s) => sum + (s.overallProgress || 0), 0) / totalSites) : 0;

    res.json({
      success: true,
      data: {
        totalSites,
        activeSites,
        completedSites,
        onHoldSites,
        delayedSites,
        upcomingCompletion,
        avgProgress,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ── 2. List & Register Sites ─────────────────────────────────────────────────
router.get("/", async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const search = (req.query.search || "").trim();
    const where = {
      deletedAt: null,
      isArchived: req.query.archived === "true",
      ...(req.query.status && req.query.status !== "ALL" ? { status: req.query.status } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { siteCode: { contains: search, mode: "insensitive" } },
              { city: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.site.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: {
          client: { select: { id: true, fullName: true, phone: true } },
          manager: { select: { id: true, fullName: true } },
          supervisor: { select: { id: true, fullName: true } },
        },
      }),
      prisma.site.count({ where }),
    ]);

    res.json({ success: true, data: items, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.post("/", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const clientMode = req.body.clientMode === "manual" ? "manual" : "existing";
    const siteName = (req.body.name || "").trim();
    const siteAddress = (req.body.address || "").trim();
    const siteCity = (req.body.city || "").trim();
    const siteState = (req.body.state || "").trim();
    const sitePinCode = (req.body.pinCode || "").trim();

    if (!siteName || !siteAddress || !siteCity || !siteState || !sitePinCode) {
      return res.status(400).json({
        success: false,
        message: "Site name, address, city, state, and PIN code are required.",
      });
    }

    if (clientMode === "existing" && !req.body.clientId) {
      return res.status(400).json({
        success: false,
        message: "Please select an existing CRM client.",
      });
    }

    const newClient = req.body.newClient || {};
    if (clientMode === "manual") {
      const cName = (newClient.fullName || "").trim();
      const cPhone = (newClient.phone || "").trim();
      const cCity = (newClient.city || "").trim();
      const cState = (newClient.state || "").trim();
      const cPin = (newClient.pinCode || "").trim();
      if (!cName || !cPhone || !cCity || !cState || !cPin) {
        return res.status(400).json({
          success: false,
          message: "Client full name, mobile number, city, state, and PIN code are required.",
        });
      }

      const orFilters = [{ phone: cPhone }];
      const cEmail = (newClient.email || "").trim().toLowerCase();
      if (cEmail) {
        orFilters.push({ email: { equals: cEmail, mode: "insensitive" } });
      }
      const duplicateClient = await prisma.customer.findFirst({
        where: { deletedAt: null, OR: orFilters },
        select: { id: true, fullName: true, phone: true, email: true, address: true },
      });

      if (duplicateClient) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_CLIENT",
          message: `Client "${duplicateClient.fullName}" already exists with matching phone or email.`,
          duplicateClient,
        });
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      let resolvedClientId = req.body.clientId;
      let createdClient = null;

      if (clientMode === "manual") {
        const cAddressParts = [
          (newClient.address || "").trim(),
          (newClient.city || "").trim(),
          (newClient.state || "").trim(),
        ].filter(Boolean);
        const cPin = (newClient.pinCode || "").trim();
        const formattedAddress =
          cAddressParts.join(", ") + (cPin ? ` - ${cPin}` : "");
        const altPhone = (newClient.alternatePhone || "").trim();

        createdClient = await tx.customer.create({
          data: {
            fullName: newClient.fullName.trim(),
            phone: newClient.phone.trim(),
            email: (newClient.email || "").trim() || null,
            address: formattedAddress || null,
            notes: altPhone ? `Alternate Mobile: ${altPhone}` : null,
          },
        });
        resolvedClientId = createdClient.id;
      }

      const count = await tx.site.count();
      const siteCode = `SITE-${String(count + 1).padStart(4, "0")}`;

      const site = await tx.site.create({
        data: {
          siteCode,
          name: siteName,
          clientId: resolvedClientId,
          address: siteAddress,
          city: siteCity,
          state: siteState,
          pinCode: sitePinCode,
          projectType: req.body.projectType || "Full Home Interior",
          description: req.body.description || null,
          managerId: req.body.managerId || null,
          supervisorId: req.body.supervisorId || null,
          startDate: req.body.startDate ? new Date(req.body.startDate) : null,
          expectedCompletionDate: req.body.expectedCompletionDate ? new Date(req.body.expectedCompletionDate) : null,
          budget: parseBudget(req.body.budget),
          status: req.body.status || "ACTIVE",
          progressItems: {
            create: WORK_CATEGORIES.map((category) => ({ category, progressPercent: 0, status: "Not Started" })),
          },
          milestones: {
            create: SITE_MILESTONES.map((title, idx) => ({ title, sortOrder: idx + 1 })),
          },
        },
        include: { client: true, manager: true, supervisor: true },
      });

      return { site, createdClient };
    });

    if (result.createdClient) {
      await logAudit({ userId: req.user.id, action: "CREATE_CUSTOMER", entityType: "Customer", entityId: result.createdClient.id });
    }
    await logAudit({ userId: req.user.id, action: "CREATE_SITE", entityType: "Site", entityId: result.site.id });
    res.status(201).json({ success: true, data: result.site, createdClient: result.createdClient });
  } catch (err) {
    next(err);
  }
});

// ── 3. Site Details, Edit, Archive ───────────────────────────────────────────
router.get("/:id", async (req, res, next) => {
  try {
    const site = await prisma.site.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: {
        client: true,
        manager: { select: { id: true, fullName: true, phone: true, designation: true } },
        supervisor: { select: { id: true, fullName: true, phone: true, designation: true } },
        progressItems: { orderBy: { createdAt: "asc" } },
        dailyUpdates: { orderBy: { updateDate: "desc" } },
        visits: { orderBy: { visitDate: "desc" } },
        inspections: { orderBy: { inspectionDate: "desc" } },
        gallery: { orderBy: { capturedDate: "desc" } },
        documents: { orderBy: { createdAt: "desc" } },
        milestones: { orderBy: { sortOrder: "asc" } },
        tasks: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } },
        expenses: { where: { deletedAt: null }, orderBy: { expenseDate: "desc" } },
      },
    });
    if (!site) return res.status(404).json({ success: false, message: "Site not found" });
    res.json({ success: true, data: site });
  } catch (err) {
    next(err);
  }
});

router.put("/:id", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const data = { ...req.body };
    if (data.budget !== undefined) data.budget = parseBudget(data.budget);
    if (data.startDate) data.startDate = new Date(data.startDate);
    if (data.expectedCompletionDate) data.expectedCompletionDate = new Date(data.expectedCompletionDate);
    const updated = await prisma.site.update({ where: { id: req.params.id }, data });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id/archive", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const updated = await prisma.site.update({
      where: { id: req.params.id },
      data: { isArchived: req.body.isArchived !== false, status: "ARCHIVED" },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

// ── 4. Work Category Progress Tracking (Auto-calculates Site Overall Progress) ─
router.patch("/:id/progress/:progressId", requireRoles("ADMIN", "MANAGER", "PROJECT_MANAGER", "EMPLOYEE"), async (req, res, next) => {
  try {
    const pct = Math.min(100, Math.max(0, Number(req.body.progressPercent) || 0));
    const status = req.body.status || (pct === 100 ? "Completed" : pct > 0 ? "In Progress" : "Not Started");

    const result = await prisma.$transaction(async (tx) => {
      const item = await tx.siteProgress.update({
        where: { id: req.params.progressId },
        data: {
          workDescription: req.body.workDescription,
          startDate: req.body.startDate ? new Date(req.body.startDate) : undefined,
          expectedCompletionDate: req.body.expectedCompletionDate ? new Date(req.body.expectedCompletionDate) : undefined,
          actualCompletionDate: pct === 100 ? new Date() : req.body.actualCompletionDate ? new Date(req.body.actualCompletionDate) : undefined,
          progressPercent: pct,
          status,
          remarks: req.body.remarks,
        },
      });

      const all = await tx.siteProgress.findMany({ where: { siteId: req.params.id } });
      const overallProgress = all.length > 0 ? Math.round(all.reduce((s, p) => s + p.progressPercent, 0) / all.length) : 0;
      await tx.site.update({ where: { id: req.params.id }, data: { overallProgress } });
      return { item, overallProgress };
    });

    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

// ── 5. Daily Site Updates ────────────────────────────────────────────────────
router.post("/:id/daily-updates", upload.array("photos", 6), async (req, res, next) => {
  try {
    const photos = (req.files || []).map((f) => `/uploads/sites/${f.filename}`);
    const update = await prisma.siteDailyUpdate.create({
      data: {
        siteId: req.params.id,
        updateDate: req.body.updateDate ? new Date(req.body.updateDate) : new Date(),
        completedWork: req.body.completedWork || "",
        pendingWork: req.body.pendingWork || null,
        progressPercent: Math.min(100, Math.max(0, Number(req.body.progressPercent) || 0)),
        remarks: req.body.remarks || null,
        issues: req.body.issues || null,
        photosJson: photos,
        submittedBy: req.user.name,
      },
    });
    res.status(201).json({ success: true, data: update });
  } catch (err) {
    next(err);
  }
});

// ── 6. Site Visits & Inspections ─────────────────────────────────────────────
router.post("/:id/visits", async (req, res, next) => {
  try {
    const visit = await prisma.siteVisit.create({
      data: {
        siteId: req.params.id,
        visitDate: req.body.visitDate ? new Date(req.body.visitDate) : new Date(),
        visitorName: req.body.visitorName || req.user.name,
        purpose: req.body.purpose || null,
        notes: req.body.notes || null,
        status: req.body.status || "Scheduled",
      },
    });
    res.status(201).json({ success: true, data: visit });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/inspections", upload.array("photos", 6), async (req, res, next) => {
  try {
    const photos = (req.files || []).map((f) => `/uploads/sites/${f.filename}`);
    const checklist = typeof req.body.checklist === "string" ? JSON.parse(req.body.checklist) : req.body.checklist || [];
    const inspection = await prisma.siteInspection.create({
      data: {
        siteId: req.params.id,
        inspectionDate: req.body.inspectionDate ? new Date(req.body.inspectionDate) : new Date(),
        inspectorName: req.body.inspectorName || req.user.name,
        checklistJson: checklist,
        siteCondition: req.body.siteCondition || "Good",
        issuesIdentified: req.body.issuesIdentified || null,
        correctiveActions: req.body.correctiveActions || null,
        photosJson: photos,
        nextInspectionDate: req.body.nextInspectionDate ? new Date(req.body.nextInspectionDate) : null,
      },
    });
    res.status(201).json({ success: true, data: inspection });
  } catch (err) {
    next(err);
  }
});

// ── 7. Site Gallery (Images & Videos) ────────────────────────────────────────
router.post("/:id/gallery", upload.array("media", 10), async (req, res, next) => {
  try {
    if (!req.files || req.files.length === 0) return res.status(400).json({ success: false, message: "No media uploaded" });
    const created = await Promise.all(
      req.files.map((f) =>
        prisma.siteGallery.create({
          data: {
            siteId: req.params.id,
            title: req.body.title || f.originalname,
            mediaType: f.mimetype.startsWith("video/") ? "VIDEO" : "IMAGE",
            fileUrl: `/uploads/sites/${f.filename}`,
            workCategory: req.body.workCategory || "General",
            comparisonTag: req.body.comparisonTag || "GENERAL",
            uploadedBy: req.user.name,
          },
        })
      )
    );
    res.status(201).json({ success: true, data: created });
  } catch (err) {
    next(err);
  }
});

router.delete("/:id/gallery/:mediaId", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    await prisma.siteGallery.delete({ where: { id: req.params.mediaId } });
    res.json({ success: true, message: "Media deleted" });
  } catch (err) {
    next(err);
  }
});

// ── 8. Site Documents (PDF, JPG, PNG, DOCX) ──────────────────────────────────
router.post("/:id/documents", upload.single("document"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: "Document file is required" });
    const doc = await prisma.siteDocument.create({
      data: {
        siteId: req.params.id,
        docType: req.body.docType || "Floor Plan",
        title: req.body.title || req.file.originalname,
        fileUrl: `/uploads/sites/${req.file.filename}`,
        mimeType: req.file.mimetype,
        uploadedBy: req.user.name,
      },
    });
    res.status(201).json({ success: true, data: doc });
  } catch (err) {
    next(err);
  }
});

router.delete("/:id/documents/:docId", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    await prisma.siteDocument.delete({ where: { id: req.params.docId } });
    res.json({ success: true, message: "Document deleted" });
  } catch (err) {
    next(err);
  }
});

// ── 9. Site Milestones ───────────────────────────────────────────────────────
router.patch("/:id/milestones/:milestoneId", async (req, res, next) => {
  try {
    const updated = await prisma.siteMilestone.update({
      where: { id: req.params.milestoneId },
      data: {
        plannedDate: req.body.plannedDate ? new Date(req.body.plannedDate) : undefined,
        actualDate: req.body.actualDate ? new Date(req.body.actualDate) : req.body.isCompleted ? new Date() : undefined,
        isCompleted: req.body.isCompleted !== undefined ? Boolean(req.body.isCompleted) : undefined,
      },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
