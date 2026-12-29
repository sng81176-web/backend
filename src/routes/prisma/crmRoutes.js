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
router.use(requireAuth, requireRoles("ADMIN", "MANAGER", "SALES_EXECUTIVE", "EMPLOYEE"));

// ── Multer Setup for Lead Documents (PDF, JPG, PNG, DOCX) ────────────────────
const crmUploadDir = path.join(__dirname, "../../../uploads/crm");
if (!fs.existsSync(crmUploadDir)) fs.mkdirSync(crmUploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, crmUploadDir),
  filename: (_req, file, cb) => {
    const safeName = `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    cb(null, safeName);
  },
});

const uploadLeadDoc = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      "application/pdf",
      "image/jpeg",
      "image/png",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only PDF, JPG, PNG, and DOCX files are allowed"));
  },
});

// ── 11 Exact Lead Stages ─────────────────────────────────────────────────────
const STAGE_TO_ENUM = {
  "New Lead": "NEW",
  "Contacted": "CONTACTED",
  "Qualified": "QUALIFIED",
  "Consultation": "CONSULTATION",
  "Site Visit": "SITE_VISIT",
  "Design": "DESIGN",
  "Quotation": "QUOTATION",
  "Proposal Sent": "PROPOSAL_SENT",
  "Negotiation": "NEGOTIATION",
  "Approved": "APPROVED",
  "Converted": "CONVERTED",
  "Not Converted": "NOT_CONVERTED",
  "Lost": "LOST",
};

const ENUM_TO_STAGE = Object.fromEntries(Object.entries(STAGE_TO_ENUM).map(([k, v]) => [v, k]));

const ALL_11_STAGES = [
  "New Lead",
  "Contacted",
  "Qualified",
  "Consultation",
  "Site Visit",
  "Design",
  "Quotation",
  "Negotiation",
  "Approved",
  "Converted",
  "Not Converted",
];

function parseEstimatedBudget(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  if (trimmed === "" || trimmed.toLowerCase() === "null" || trimmed.toLowerCase() === "undefined") {
    return null;
  }
  if (!/^-?\d+(\.\d+)?$/.test(trimmed) || !Number.isFinite(Number(trimmed))) {
    const err = new Error("Invalid estimatedBudget: must be a valid numeric value.");
    err.statusCode = 400;
    throw err;
  }
  return new Prisma.Decimal(trimmed);
}

function mapLead(l) {
  return {
    ...l,
    _id: l.id,
    name: l.fullName,
    clientName: l.fullName,
    stage: ENUM_TO_STAGE[l.status] || l.status,
    statusLabel: ENUM_TO_STAGE[l.status] || l.status,
    budget: Number(l.estimatedBudget || 0),
    source: l.source?.name || "Manual Entry",
    assignedToName: l.assignedTo?.fullName || "Unassigned",
    latestRemark: l.remarksList?.[0]?.remark || l.notes || "",
  };
}

function buildLeadWhere(req) {
  const search = (req.query.search || "").trim();
  const isEmployeeOnly =
    req.userRoleNames.includes("EMPLOYEE") &&
    !req.userRoleNames.some((r) => ["SUPER_ADMIN", "ADMIN", "MANAGER", "SALES_EXECUTIVE"].includes(r));

  const stageParam =
    req.query.stage && req.query.stage !== "All"
      ? STAGE_TO_ENUM[req.query.stage] || req.query.stage
      : req.query.status && req.query.status !== "All"
        ? STAGE_TO_ENUM[req.query.status] || req.query.status
        : null;

  const dateFilter = {};
  if (req.query.startDate) dateFilter.gte = new Date(req.query.startDate);
  if (req.query.endDate) {
    const end = new Date(req.query.endDate);
    end.setHours(23, 59, 59, 999);
    dateFilter.lte = end;
  }

  return {
    deletedAt: null,
    ...(isEmployeeOnly && req.user.employee?.id ? { assignedToId: req.user.employee.id } : {}),
    ...(stageParam ? { status: stageParam } : {}),
    ...(req.query.priority ? { priority: req.query.priority } : {}),
    ...(req.query.assignedTo ? { assignedToId: req.query.assignedTo } : {}),
    ...(req.query.source && req.query.source !== "All"
      ? { source: { name: { equals: req.query.source, mode: "insensitive" } } }
      : {}),
    ...(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}),
    ...(search
      ? {
          OR: [
            { fullName: { contains: search, mode: "insensitive" } },
            { phone: { contains: search, mode: "insensitive" } },
            { propertyName: { contains: search, mode: "insensitive" } },
            { location: { contains: search, mode: "insensitive" } },
            { leadNumber: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };
}

// ── Dashboard Analytics Endpoints ────────────────────────────────────────────
router.get("/leads/dashboard/summary", async (_req, res, next) => {
  try {
    const [activeLeads, convertedClients, pendingFollowups, consultations, dealValueAgg] = await Promise.all([
      prisma.lead.count({ where: { deletedAt: null, status: { notIn: ["CONVERTED", "NOT_CONVERTED", "LOST"] } } }),
      prisma.customer.count({ where: { deletedAt: null } }),
      prisma.leadActivity.count({ where: { activityType: "FOLLOW_UP" } }),
      prisma.consultation.count(),
      // Avoid double counting converted leads in pipeline estimated deal value
      prisma.lead.aggregate({
        where: { deletedAt: null, status: { notIn: ["CONVERTED", "NOT_CONVERTED", "LOST"] } },
        _sum: { estimatedBudget: true },
      }),
    ]);

    res.json({
      success: true,
      data: {
        activeLeads,
        convertedClients,
        pendingFollowups,
        consultations,
        estimatedDealValue: Number(dealValueAgg._sum.estimatedBudget || 0),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/leads/dashboard/stages", async (_req, res, next) => {
  try {
    const grouped = await prisma.lead.groupBy({
      by: ["status"],
      where: { deletedAt: null },
      _count: { id: true },
      _sum: { estimatedBudget: true },
    });

    const stageSummary = {};
    ALL_11_STAGES.forEach((s) => (stageSummary[s] = { count: 0, value: 0 }));
    grouped.forEach((g) => {
      const label = ENUM_TO_STAGE[g.status] || g.status;
      if (!stageSummary[label]) stageSummary[label] = { count: 0, value: 0 };
      stageSummary[label].count += g._count.id;
      stageSummary[label].value += Number(g._sum.estimatedBudget || 0);
    });

    res.json({ success: true, data: stageSummary });
  } catch (err) {
    next(err);
  }
});

router.get("/leads/dashboard/sources", async (_req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [facebook, instagram, todayLeads, newLeads, assignedLeads, convertedLeads] = await Promise.all([
      prisma.lead.count({ where: { deletedAt: null, source: { name: { equals: "Facebook", mode: "insensitive" } } } }),
      prisma.lead.count({ where: { deletedAt: null, source: { name: { equals: "Instagram", mode: "insensitive" } } } }),
      prisma.lead.count({ where: { deletedAt: null, createdAt: { gte: today } } }),
      prisma.lead.count({ where: { deletedAt: null, status: "NEW" } }),
      prisma.lead.count({ where: { deletedAt: null, assignedToId: { not: null } } }),
      prisma.lead.count({ where: { deletedAt: null, status: "CONVERTED" } }),
    ]);

    res.json({
      success: true,
      data: { facebook, instagram, today: todayLeads, newLeads, assignedLeads, convertedLeads },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/leads/dashboard/follow-ups", async (_req, res, next) => {
  try {
    const upcoming = await prisma.lead.findMany({
      where: { deletedAt: null, nextFollowUpAt: { not: null } },
      orderBy: { nextFollowUpAt: "asc" },
      take: 25,
      include: { source: true, assignedTo: { select: { id: true, fullName: true } } },
    });
    res.json({ success: true, data: upcoming.map(mapLead) });
  } catch (err) {
    next(err);
  }
});

router.get("/leads/export/csv", async (req, res, next) => {
  try {
    const where = buildLeadWhere(req);
    const leads = await prisma.lead.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { source: true, assignedTo: { select: { fullName: true } } },
    });

    const header = "Lead Number,Client Name,Phone,Email,Property,Scope,Budget,Source,Assigned To,Stage,Next Follow-up\n";
    const rows = leads
      .map((l) =>
        [
          l.leadNumber || l.id,
          `"${(l.fullName || "").replace(/"/g, '""')}"`,
          l.phone || "",
          l.email || "",
          `"${(l.propertyName || l.location || "").replace(/"/g, '""')}"`,
          `"${(l.projectScope || l.propertyType || "").replace(/"/g, '""')}"`,
          Number(l.estimatedBudget || 0),
          l.source?.name || "",
          `"${(l.assignedTo?.fullName || "Unassigned").replace(/"/g, '""')}"`,
          ENUM_TO_STAGE[l.status] || l.status,
          l.nextFollowUpAt ? new Date(l.nextFollowUpAt).toISOString().split("T")[0] : "",
        ].join(",")
      )
      .join("\n");

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", "attachment; filename=aru-crm-leads.csv");
    res.send(header + rows);
  } catch (err) {
    next(err);
  }
});

// ── Leads CRUD ───────────────────────────────────────────────────────────────
router.get("/leads", async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const where = buildLeadWhere(req);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [items, total, facebook, instagram, todayCount, newCount, assignedCount, convertedCount, valueAgg, stageGrouped] =
      await Promise.all([
        prisma.lead.findMany({
          where,
          skip,
          take,
          orderBy: { createdAt: "desc" },
          include: {
            source: true,
            assignedTo: { select: { id: true, fullName: true } },
            remarksList: { orderBy: { createdAt: "desc" }, take: 1 },
          },
        }),
        prisma.lead.count({ where }),
        prisma.lead.count({ where: { deletedAt: null, source: { name: { equals: "Facebook", mode: "insensitive" } } } }),
        prisma.lead.count({ where: { deletedAt: null, source: { name: { equals: "Instagram", mode: "insensitive" } } } }),
        prisma.lead.count({ where: { deletedAt: null, createdAt: { gte: today } } }),
        prisma.lead.count({ where: { deletedAt: null, status: "NEW" } }),
        prisma.lead.count({ where: { deletedAt: null, assignedToId: { not: null } } }),
        prisma.lead.count({ where: { deletedAt: null, status: "CONVERTED" } }),
        prisma.lead.aggregate({
          where: { deletedAt: null, status: { notIn: ["CONVERTED", "NOT_CONVERTED", "LOST"] } },
          _sum: { estimatedBudget: true },
        }),
        prisma.lead.groupBy({
          by: ["status"],
          where: { deletedAt: null },
          _count: { id: true },
          _sum: { estimatedBudget: true },
        }),
      ]);

    const stageSummary = {};
    ALL_11_STAGES.forEach((s) => (stageSummary[s] = { count: 0, value: 0 }));
    stageGrouped.forEach((g) => {
      const label = ENUM_TO_STAGE[g.status] || g.status;
      if (!stageSummary[label]) stageSummary[label] = { count: 0, value: 0 };
      stageSummary[label].count += g._count.id;
      stageSummary[label].value += Number(g._sum.estimatedBudget || 0);
    });

    const mapped = items.map(mapLead);
    res.json({
      success: true,
      data: mapped,
      leads: mapped,
      campaigns: [],
      stageSummary,
      totalValueAll: Number(valueAgg._sum.estimatedBudget || 0),
      counts: {
        total,
        facebook,
        instagram,
        today: todayCount,
        newLeads: newCount,
        assignedLeads: assignedCount,
        convertedLeads: convertedCount,
      },
      meta: buildPageMeta(total, page, limit),
    });
  } catch (err) {
    next(err);
  }
});

router.get("/leads/:id", async (req, res, next) => {
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: {
        source: true,
        assignedTo: { select: { id: true, fullName: true, employeeCode: true } },
        remarksList: { orderBy: { createdAt: "desc" } },
        stageHistory: { orderBy: { createdAt: "desc" } },
        documents: { orderBy: { createdAt: "desc" } },
        activities: { orderBy: { createdAt: "desc" } },
        consultations: { orderBy: { consultationDate: "desc" } },
      },
    });
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found" });
    res.json({ success: true, data: mapLead(lead) });
  } catch (err) {
    next(err);
  }
});

router.post("/leads", uploadLeadDoc.array("attachments", 5), async (req, res, next) => {
  try {
    if (typeof req.body?.data === "string") {
      try {
        req.body = { ...req.body, ...JSON.parse(req.body.data) };
      } catch {
        return res.status(400).json({ success: false, message: "Invalid JSON in lead data payload." });
      }
    }
    const fullName = (req.body.fullName || req.body.name || req.body.clientName || "").trim();
    const phone = (req.body.phone || "").trim();
    if (!fullName || !phone) {
      return res.status(400).json({ success: false, message: "Full name and mobile number are required" });
    }

    const dup = await prisma.lead.findFirst({ where: { phone, deletedAt: null } });
    if (dup && req.body.allowDuplicate !== "true") {
      return res.status(409).json({ success: false, message: `Lead with phone ${phone} already exists (${dup.leadNumber || dup.fullName})` });
    }

    let sourceId = req.body.sourceId || null;
    const sourceName = req.body.source || req.body.leadSource || "Manual Entry";
    if (!sourceId && sourceName) {
      const src = await prisma.leadSource.upsert({
        where: { name: String(sourceName) },
        update: {},
        create: { name: String(sourceName) },
      });
      sourceId = src.id;
    }

    const count = await prisma.lead.count();
    const leadNumber = `LD-${String(count + 1).padStart(4, "0")}`;
    const status = req.body.stage || req.body.status ? STAGE_TO_ENUM[req.body.stage || req.body.status] || req.body.status : "NEW";

    const lead = await prisma.lead.create({
      data: {
        leadNumber,
        fullName,
        phone,
        alternatePhone: req.body.alternatePhone || null,
        email: req.body.email || null,
        address: req.body.address || null,
        propertyName: req.body.propertyName || null,
        propertyType: req.body.propertyType || null,
        location: req.body.location || req.body.city || null,
        projectScope: req.body.projectScope || null,
        estimatedBudget: parseEstimatedBudget(req.body.estimatedBudget ?? req.body.budget),
        status,
        priority: req.body.priority || "MEDIUM",
        sourceId,
        assignedToId: req.body.assignedToId || req.body.assignedTo || null,
        nextFollowUpAt: req.body.nextFollowUp || req.body.nextFollowUpAt ? new Date(req.body.nextFollowUp || req.body.nextFollowUpAt) : null,
        notes: req.body.notes || req.body.remarks || null,
        createdByName: req.user.name,
        stageHistory: {
          create: { fromStage: null, toStage: ENUM_TO_STAGE[status] || status, changedBy: req.user.name, notes: "Lead created" },
        },
        remarksList:
          req.body.remarks || req.body.notes
            ? { create: { remark: req.body.remarks || req.body.notes, employeeName: req.user.name } }
            : undefined,
        documents:
          req.files && req.files.length > 0
            ? {
                create: req.files.map((f) => ({
                  fileName: f.originalname,
                  fileUrl: `/uploads/crm/${f.filename}`,
                  mimeType: f.mimetype,
                  uploadedBy: req.user.name,
                })),
              }
            : undefined,
      },
      include: { source: true, assignedTo: { select: { id: true, fullName: true } }, remarksList: true },
    });

    await logAudit({ userId: req.user.id, action: "CREATE_LEAD", entityType: "Lead", entityId: lead.id });
    res.status(201).json({ success: true, data: mapLead(lead) });
  } catch (err) {
    next(err);
  }
});

router.put("/leads/:id", async (req, res, next) => {
  try {
    const data = {};
    if (req.body.fullName || req.body.name || req.body.clientName) {
      data.fullName = req.body.fullName || req.body.name || req.body.clientName;
    }
    if (req.body.phone !== undefined) data.phone = req.body.phone;
    if (req.body.alternatePhone !== undefined) data.alternatePhone = req.body.alternatePhone;
    if (req.body.email !== undefined) data.email = req.body.email || null;
    if (req.body.address !== undefined) data.address = req.body.address;
    if (req.body.propertyName !== undefined) data.propertyName = req.body.propertyName;
    if (req.body.propertyType !== undefined) data.propertyType = req.body.propertyType;
    if (req.body.location !== undefined) data.location = req.body.location;
    if (req.body.projectScope !== undefined) data.projectScope = req.body.projectScope;
    if (req.body.estimatedBudget !== undefined || req.body.budget !== undefined) {
      data.estimatedBudget = parseEstimatedBudget(req.body.estimatedBudget ?? req.body.budget);
    }
    if (req.body.stage || req.body.status) {
      data.status = STAGE_TO_ENUM[req.body.stage || req.body.status] || req.body.status;
    }
    if (req.body.priority) data.priority = req.body.priority;
    if (req.body.assignedToId !== undefined || req.body.assignedTo !== undefined) {
      data.assignedToId = req.body.assignedToId || req.body.assignedTo || null;
    }
    if (req.body.nextFollowUp || req.body.nextFollowUpAt) {
      data.nextFollowUpAt = new Date(req.body.nextFollowUp || req.body.nextFollowUpAt);
    }
    if (req.body.notes !== undefined || req.body.remarks !== undefined) {
      data.notes = req.body.notes ?? req.body.remarks;
    }

    const lead = await prisma.lead.update({
      where: { id: req.params.id },
      data,
      include: { source: true, assignedTo: { select: { id: true, fullName: true } } },
    });
    await logAudit({ userId: req.user.id, action: "UPDATE_LEAD", entityType: "Lead", entityId: lead.id });
    res.json({ success: true, data: mapLead(lead) });
  } catch (err) {
    next(err);
  }
});

router.patch("/leads/:id/stage", async (req, res, next) => {
  try {
    const newStageLabel = req.body.stage || req.body.status;
    const newStatus = STAGE_TO_ENUM[newStageLabel] || newStageLabel;
    const updated = await prisma.$transaction(async (tx) => {
      const prev = await tx.lead.findUnique({ where: { id: req.params.id } });
      if (!prev) throw Object.assign(new Error("Lead not found"), { statusCode: 404 });
      const lead = await tx.lead.update({
        where: { id: req.params.id },
        data: { status: newStatus },
        include: { source: true, assignedTo: { select: { id: true, fullName: true } } },
      });
      await tx.leadStageHistory.create({
        data: {
          leadId: lead.id,
          fromStage: ENUM_TO_STAGE[prev.status] || prev.status,
          toStage: ENUM_TO_STAGE[newStatus] || newStatus,
          changedBy: req.user.name,
          notes: req.body.notes || null,
        },
      });
      return lead;
    });
    await logAudit({ userId: req.user.id, action: "UPDATE_LEAD_STAGE", entityType: "Lead", entityId: updated.id });
    res.json({ success: true, data: mapLead(updated) });
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/assign", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const lead = await prisma.lead.update({
      where: { id: req.params.id },
      data: { assignedToId: req.body.assignedToId || req.body.employeeId || null },
      include: { source: true, assignedTo: { select: { id: true, fullName: true } } },
    });
    await logAudit({ userId: req.user.id, action: "ASSIGN_LEAD", entityType: "Lead", entityId: lead.id });
    res.json({ success: true, data: mapLead(lead) });
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/remarks", async (req, res, next) => {
  try {
    const text = (req.body.remark || req.body.remarks || req.body.notes || "").trim();
    if (!text) return res.status(400).json({ success: false, message: "Remark text is required" });

    const remark = await prisma.$transaction(async (tx) => {
      const r = await tx.leadRemark.create({
        data: { leadId: req.params.id, remark: text, employeeName: req.user.name },
      });
      await tx.lead.update({ where: { id: req.params.id }, data: { notes: text } });
      return r;
    });
    await logAudit({ userId: req.user.id, action: "ADD_LEAD_REMARK", entityType: "Lead", entityId: req.params.id });
    res.status(201).json({ success: true, data: remark });
  } catch (err) {
    next(err);
  }
});

router.get("/leads/:id/history", async (req, res, next) => {
  try {
    const [stageHistory, remarks, activities, documents] = await Promise.all([
      prisma.leadStageHistory.findMany({ where: { leadId: req.params.id }, orderBy: { createdAt: "desc" } }),
      prisma.leadRemark.findMany({ where: { leadId: req.params.id }, orderBy: { createdAt: "desc" } }),
      prisma.leadActivity.findMany({ where: { leadId: req.params.id }, orderBy: { createdAt: "desc" } }),
      prisma.leadDocument.findMany({ where: { leadId: req.params.id }, orderBy: { createdAt: "desc" } }),
    ]);
    res.json({ success: true, data: { stageHistory, remarks, activities, documents } });
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/documents", uploadLeadDoc.array("attachments", 5), async (req, res, next) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, message: "No files uploaded" });
    }
    const created = await Promise.all(
      req.files.map((f) =>
        prisma.leadDocument.create({
          data: {
            leadId: req.params.id,
            fileName: f.originalname,
            fileUrl: `/uploads/crm/${f.filename}`,
            mimeType: f.mimetype,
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

router.delete("/leads/:id/documents/:docId", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    await prisma.leadDocument.delete({ where: { id: req.params.docId } });
    res.json({ success: true, message: "Document deleted" });
  } catch (err) {
    next(err);
  }
});

router.delete("/leads/:id", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    await prisma.lead.update({ where: { id: req.params.id }, data: { deletedAt: new Date() } });
    await logAudit({ userId: req.user.id, action: "DELETE_LEAD", entityType: "Lead", entityId: req.params.id });
    res.json({ success: true, message: "Lead deleted" });
  } catch (err) {
    next(err);
  }
});

async function convertLeadHandler(req, res, next) {
  try {
    const customer = await prisma.$transaction(async (tx) => {
      const existingLead = await tx.lead.findUnique({ where: { id: req.params.id } });
      if (!existingLead) throw Object.assign(new Error("Lead not found"), { statusCode: 404 });
      if (existingLead.status === "CONVERTED") {
        throw Object.assign(new Error("Lead is already converted to a client"), { statusCode: 409 });
      }

      const dupClient = await tx.customer.findFirst({ where: { phone: existingLead.phone, deletedAt: null } });
      if (dupClient) {
        throw Object.assign(new Error(`Client with phone ${existingLead.phone} already exists`), { statusCode: 409 });
      }

      await tx.lead.update({
        where: { id: existingLead.id },
        data: { status: "CONVERTED", convertedAt: new Date(), convertedByName: req.user.name },
      });

      await tx.leadStageHistory.create({
        data: {
          leadId: existingLead.id,
          fromStage: ENUM_TO_STAGE[existingLead.status] || existingLead.status,
          toStage: "Converted",
          changedBy: req.user.name,
          notes: "Lead converted to client",
        },
      });

      return tx.customer.create({
        data: {
          leadId: existingLead.id,
          fullName: existingLead.fullName,
          phone: existingLead.phone,
          email: existingLead.email,
          address: existingLead.address || existingLead.location,
          notes: existingLead.notes,
        },
      });
    });

    await logAudit({ userId: req.user.id, action: "CONVERT_LEAD", entityType: "Customer", entityId: customer.id });
    res.json({ success: true, data: { ...customer, _id: customer.id, name: customer.fullName } });
  } catch (err) {
    next(err);
  }
}

router.post("/leads/:id/convert", convertLeadHandler);
router.post("/leads/:id/convert-to-client", convertLeadHandler);

// ── Follow-ups & Consultations ───────────────────────────────────────────────
router.get("/follow-ups", async (_req, res, next) => {
  try {
    const list = await prisma.leadActivity.findMany({
      where: { activityType: "FOLLOW_UP" },
      orderBy: { createdAt: "desc" },
      include: { lead: { select: { id: true, fullName: true, phone: true } }, employee: { select: { fullName: true } } },
    });
    res.json({ success: true, data: list.map((f) => ({ ...f, _id: f.id, leadName: f.lead?.fullName, notes: f.summary })) });
  } catch (err) {
    next(err);
  }
});

router.post("/follow-ups", async (req, res, next) => {
  try {
    const created = await prisma.leadActivity.create({
      data: {
        leadId: req.body.leadId,
        employeeId: req.user.employee?.id || null,
        activityType: "FOLLOW_UP",
        summary: req.body.notes || req.body.summary || "Follow-up scheduled",
        scheduledAt: req.body.scheduledAt || req.body.followUpDate ? new Date(req.body.scheduledAt || req.body.followUpDate) : null,
      },
    });
    res.status(201).json({ success: true, data: { ...created, _id: created.id } });
  } catch (err) {
    next(err);
  }
});

router.patch("/follow-ups/:id/status", async (req, res, next) => {
  try {
    const updated = await prisma.leadActivity.update({
      where: { id: req.params.id },
      data: { summary: `[${req.body.status || "Completed"}]` },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.get("/consultations", async (_req, res, next) => {
  try {
    const list = await prisma.consultation.findMany({
      orderBy: { consultationDate: "desc" },
      include: { lead: { select: { id: true, fullName: true, phone: true } } },
    });
    res.json({ success: true, data: list.map((c) => ({ ...c, _id: c.id })) });
  } catch (err) {
    next(err);
  }
});

router.post("/consultations", async (req, res, next) => {
  try {
    const created = await prisma.consultation.create({
      data: {
        leadId: req.body.leadId || null,
        clientName: req.body.clientName || req.body.name || "Client",
        consultationDate: req.body.consultationDate ? new Date(req.body.consultationDate) : new Date(),
        consultationTime: req.body.consultationTime || null,
        consultationType: req.body.consultationType || "Design Consultation",
        designerName: req.body.designerName || null,
        location: req.body.location || null,
        notes: req.body.notes || null,
      },
    });
    res.status(201).json({ success: true, data: { ...created, _id: created.id } });
  } catch (err) {
    next(err);
  }
});

router.put("/consultations/:id", async (req, res, next) => {
  try {
    const updated = await prisma.consultation.update({ where: { id: req.params.id }, data: req.body });
    res.json({ success: true, data: { ...updated, _id: updated.id } });
  } catch (err) {
    next(err);
  }
});

router.patch("/consultations/:id/status", async (req, res, next) => {
  try {
    const status = String(req.body.status || "CONFIRMED").toUpperCase();
    const updated = await prisma.consultation.update({ where: { id: req.params.id }, data: { status } });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.delete("/consultations/:id", async (req, res, next) => {
  try {
    await prisma.consultation.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: "Consultation deleted" });
  } catch (err) {
    next(err);
  }
});

router.get("/meta/accounts", (_req, res) => res.json({ success: true, accounts: [] }));

// ── Customers / Clients ──────────────────────────────────────────────────────
async function listCustomersHandler(req, res, next) {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const where = { deletedAt: null };
    const [items, total] = await Promise.all([
      prisma.customer.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: { projects: true, quotations: true, activities: { orderBy: { createdAt: "desc" }, take: 5 } },
      }),
      prisma.customer.count({ where }),
    ]);
    const mapped = items.map((c) => ({ ...c, _id: c.id, name: c.fullName }));
    res.json({ success: true, data: mapped, clients: mapped, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
}

router.get("/customers", listCustomersHandler);
router.get("/clients", listCustomersHandler);

router.post("/customers", async (req, res, next) => {
  try {
    const customer = await prisma.customer.create({
      data: {
        fullName: req.body.fullName || req.body.name,
        phone: req.body.phone,
        email: req.body.email || null,
        companyName: req.body.companyName || null,
        address: req.body.address || null,
        notes: req.body.notes || null,
      },
    });
    res.status(201).json({ success: true, data: { ...customer, _id: customer.id, name: customer.fullName } });
  } catch (err) {
    next(err);
  }
});

router.post("/customers/:id/activities", async (req, res, next) => {
  try {
    const activity = await prisma.customerActivity.create({
      data: {
        customerId: req.params.id,
        employeeId: req.user.employee?.id || null,
        activityType: req.body.activityType || "NOTE",
        summary: req.body.summary,
        followUpAt: req.body.followUpAt ? new Date(req.body.followUpAt) : null,
      },
    });
    res.status(201).json({ success: true, data: activity });
  } catch (err) {
    next(err);
  }
});

// ── Projects Management Overview for CRM ─────────────────────────────────────
router.get("/projects-overview", async (_req, res, next) => {
  try {
    const [projects, sites] = await Promise.all([
      prisma.project.findMany({
        where: { deletedAt: null },
        orderBy: { updatedAt: "desc" },
        include: {
          customer: {
            select: {
              id: true,
              fullName: true,
              phone: true,
              email: true,
              address: true,
              activities: { orderBy: { createdAt: "desc" }, take: 3 },
            },
          },
          projectManager: { select: { id: true, fullName: true } },
          workflowTasks: { select: { section: true, status: true } },
        },
      }),
      prisma.site.findMany({
        where: { deletedAt: null },
        orderBy: { updatedAt: "desc" },
        include: {
          client: { select: { id: true, fullName: true, phone: true, email: true } },
          manager: { select: { id: true, fullName: true } },
          supervisor: { select: { id: true, fullName: true } },
        },
      }),
    ]);

    const mappedProjects = projects.map((p) => {
      const wf = p.workflowTasks || [];
      const prodApproved = wf.filter((t) => t.section === "PRODUCTION" && t.status === "APPROVED").length;
      const siteApproved = wf.filter((t) => t.section === "SITE" && t.status === "APPROVED").length;
      const totalApproved = prodApproved + siteApproved;
      const computedProgress = wf.length > 0 ? Math.round((totalApproved / wf.length) * 100) : (p.progressPercent || 0);

      return {
        id: p.id,
        name: p.name,
        location: p.location || p.customer?.address || "—",
        status: p.status,
        progressPercent: computedProgress,
        budget: Number(p.budget || 0),
        dipStage: p.dipStage || 1,
        dipStatus: p.dipStatus || "PENDING",
        productionApproved: prodApproved,
        siteApproved,
        totalApproved,
        totalWorkflowTasks: wf.length || 14,
        customer: p.customer || null,
        managerName: p.projectManager?.fullName || "Unassigned",
        startDate: p.startDate,
        deadline: p.deadline,
        updatedAt: p.updatedAt,
      };
    });

    const mappedSites = sites.map((s) => ({
      id: s.id,
      siteCode: s.siteCode,
      siteName: s.siteName,
      location: [s.city, s.state].filter(Boolean).join(", ") || s.address || "—",
      status: s.status,
      overallProgress: s.overallProgress || 0,
      projectBudget: Number(s.projectBudget || 0),
      client: s.client || null,
      managerName: s.manager?.fullName || "Unassigned",
      supervisorName: s.supervisor?.fullName || "Unassigned",
      expectedCompletionDate: s.expectedCompletionDate,
      updatedAt: s.updatedAt,
    }));

    const totalBudget =
      mappedProjects.reduce((acc, p) => acc + p.budget, 0) +
      mappedSites.reduce((acc, s) => acc + s.projectBudget, 0);

    res.json({
      success: true,
      data: {
        summary: {
          totalProjects: mappedProjects.length,
          activeProjects: mappedProjects.filter((p) => p.status !== "COMPLETED" && p.status !== "CANCELLED").length,
          completedProjects: mappedProjects.filter((p) => p.status === "COMPLETED" || p.progressPercent === 100).length,
          totalSites: mappedSites.length,
          totalBudget,
        },
        projects: mappedProjects,
        sites: mappedSites,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
