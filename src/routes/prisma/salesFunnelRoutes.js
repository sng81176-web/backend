const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { Prisma } = require("@prisma/client");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { logAudit } = require("../../utils/auditLogger");
const { persistUploadedFile } = require("../../utils/fileStorage");

const router = express.Router();
router.use(requireAuth);

const uploadDir = path.join(process.cwd(), "uploads", "sales-funnel");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => {
    const safe = `${Date.now()}-${Math.round(Math.random() * 1e6)}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    cb(null, safe);
  },
});

const floorPlanUpload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".pdf", ".jpg", ".jpeg", ".png"].includes(ext)) return cb(null, true);
    cb(new Error("Floor plan must be PDF, JPG, JPEG, or PNG."));
  },
});

const presentationUpload = multer({
  storage,
  limits: { fileSize: 30 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".pdf", ".ppt", ".pptx", ".doc", ".docx"].includes(ext)) return cb(null, true);
    cb(new Error("Presentation must be PDF, PPT, PPTX, DOC, or DOCX."));
  },
});

const FUNNEL_STAGES = [
  "NEW",
  "QUALIFIED",
  "NOT_QUALIFIED",
  "FLOOR_PLAN_UPDATED",
  "BOQ_SHARED",
  "NEGOTIATION",
  "WON",
  "LOST",
];

const ASSIGNED_TO_SELECT = {
  id: true,
  fullName: true,
  employeeCode: true,
  designation: true,
  user: {
    select: {
      userRoles: {
        include: {
          role: { select: { name: true } },
        },
      },
    },
  },
};

function isSuperAdminUser(req) {
  const roles = (req.userRoleNames || []).map((r) => String(r).toUpperCase());
  return roles.includes("SUPER_ADMIN");
}

function canAccessLead(req, lead) {
  if (isSuperAdminUser(req)) return true;
  const empId = req.user.employee?.id;
  if (!empId) return false;
  if (lead.assignedToId === empId) return true;
  return Array.isArray(lead.assignees) && lead.assignees.some((a) => a.employeeId === empId);
}

function isAdminOrSuperAdmin(req) {
  const roles = (req.userRoleNames || []).map((r) => String(r).toUpperCase());
  return roles.includes("SUPER_ADMIN") || roles.includes("ADMIN");
}

function parseMoney(val) {
  if (val === "" || val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  return new Prisma.Decimal(n.toFixed(2));
}

async function generateAhsLeadNumber(city) {
  const letters = String(city || "")
    .replace(/[^a-zA-Z]/g, "")
    .toUpperCase();
  const cityCode = (letters.slice(0, 3) || "GEN").padEnd(3, "X");
  const existingAhs = await prisma.lead.findMany({
    where: { leadNumber: { startsWith: "AHS/" } },
    select: { leadNumber: true },
  });
  let maxNum = 10000;
  for (const row of existingAhs) {
    const m = String(row.leadNumber || "").match(/-(\d+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `AHS/${cityCode}-${maxNum + 1}`;
}

async function resolveLeadSourceId(sourceName) {
  const clean = String(sourceName || "").trim();
  if (!clean) return null;
  const src = await prisma.leadSource.upsert({
    where: { name: clean },
    update: {},
    create: { name: clean },
  });
  return src.id;
}

function serializeLead(l) {
  if (!l) return null;
  const quotations = Array.isArray(l.quotations)
    ? l.quotations.map((q) => ({
        ...q,
        _id: q.id,
        quotationNumber: q.quoteNumber,
        projectTitle: q.title,
        grandTotal: Number(q.grandTotal || 0),
        subtotal: Number(q.subtotal || 0),
      }))
    : [];
  const latestBoq = quotations[0] || null;
  const projectTypes = l.projectScope
    ? String(l.projectScope)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  return {
    ...l,
    _id: l.id,
    leadId: l.leadNumber || l.id,
    name: l.fullName,
    propertyDetails: l.propertyName || l.address || l.location || "",
    propertyType: l.propertyType || "",
    projectTypes,
    city: l.location || "",
    leadSource: l.source?.name || "",
    referralName: l.referralName || "",
    leadSubStatus: l.leadSubStatus || "Active",
    nextFollowUpAt: l.nextFollowUpAt || null,
    expectedMoveInDate: l.expectedMoveInDate || null,
    availability: l.availability || "Weekends",
    requirement: l.notes || l.projectScope || "",
    estimatedValue: l.estimatedBudget !== null && l.estimatedBudget !== undefined ? Number(l.estimatedBudget) : 0,
    estimatedBudget: l.estimatedBudget !== null && l.estimatedBudget !== undefined ? Number(l.estimatedBudget) : null,
    finalValue: l.finalValue !== null && l.finalValue !== undefined ? Number(l.finalValue) : null,
    assignedToId: l.assignedToId || null,
    assignedTo: l.assignedTo
      ? {
          id: l.assignedTo.id,
          fullName: l.assignedTo.fullName,
          employeeCode: l.assignedTo.employeeCode,
          designation: l.assignedTo.designation || "",
          role: l.assignedTo.user?.userRoles?.[0]?.role?.name || "",
        }
      : null,
    assignedToName:
      Array.isArray(l.assignees) && l.assignees.length > 0
        ? l.assignees.map((a) => a.employee?.fullName).filter(Boolean).join(", ")
        : l.assignedTo?.fullName || "",
    assignedToRole: l.assignedTo?.user?.userRoles?.[0]?.role?.name || "",
    assignedToIds:
      Array.isArray(l.assignees) && l.assignees.length > 0
        ? l.assignees.map((a) => a.employeeId)
        : l.assignedToId
          ? [l.assignedToId]
          : [],
    assignedToList:
      Array.isArray(l.assignees) && l.assignees.length > 0
        ? l.assignees
            .map((a) => a.employee)
            .filter(Boolean)
            .map((emp) => ({
              id: emp.id,
              fullName: emp.fullName,
              employeeCode: emp.employeeCode,
              designation: emp.designation || "",
              role: emp.user?.userRoles?.[0]?.role?.name || "",
            }))
        : l.assignedTo
          ? [
              {
                id: l.assignedTo.id,
                fullName: l.assignedTo.fullName,
                employeeCode: l.assignedTo.employeeCode,
                designation: l.assignedTo.designation || "",
                role: l.assignedTo.user?.userRoles?.[0]?.role?.name || "",
              },
            ]
          : [],
    remarksHistory: Array.isArray(l.stageHistory) ? l.stageHistory : [],
    quotations,
    boqDetails: latestBoq
      ? {
          id: latestBoq.id,
          quoteNumber: latestBoq.quoteNumber,
          title: latestBoq.title,
          amount: latestBoq.grandTotal,
          status: latestBoq.status,
          createdAt: latestBoq.createdAt,
        }
      : null,
    presentationDetails:
      l.presentationUrl || l.presentationName || l.presentationNotes
        ? {
            url: l.presentationUrl,
            name: l.presentationName,
            notes: l.presentationNotes,
            sharedAt: l.presentationSharedAt,
          }
        : null,
  };
}

// ── 0. List Assignable Team Members (Super Admin only) ──────────────────────
router.get("/assignees", requireRoles("SUPER_ADMIN"), async (_req, res, next) => {
  try {
    const employees = await prisma.employee.findMany({
      where: { deletedAt: null, status: "ACTIVE" },
      orderBy: { fullName: "asc" },
      select: {
        id: true,
        fullName: true,
        employeeCode: true,
        designation: true,
        user: {
          select: {
            email: true,
            userRoles: { include: { role: { select: { name: true } } } },
          },
        },
      },
    });
    const data = employees.map((e) => ({
      id: e.id,
      fullName: e.fullName,
      employeeCode: e.employeeCode,
      designation: e.designation || "",
      email: e.user?.email || "",
      role: e.user?.userRoles?.[0]?.role?.name || "EMPLOYEE",
    }));
    res.json({ success: true, data, assignees: data });
  } catch (err) {
    next(err);
  }
});

// ── 1. Get All Leads + 8-Stage Counts ────────────────────────────────────────
router.get("/leads", async (req, res, next) => {
  try {
    const stage = (req.query.stage || "").trim().toUpperCase();
    const followUpOnly = String(req.query.followUpOnly || "").toLowerCase() === "true";
    const search = (req.query.search || "").trim();
    const startDate = req.query.startDate ? new Date(req.query.startDate) : null;
    const endDate = req.query.endDate ? new Date(req.query.endDate) : null;
    if (endDate) endDate.setHours(23, 59, 59, 999);

    const isSuper = isSuperAdminUser(req);
    const empId = req.user.employee?.id || "00000000-0000-0000-0000-000000000000";
    const assignedToFilterParam = (req.query.assignedToId || "").trim();
    let visibilityFilter = {};
    if (!isSuper) {
      visibilityFilter = {
        OR: [
          { assignedToId: empId },
          { assignees: { some: { employeeId: empId } } },
        ],
      };
    } else if (assignedToFilterParam === "UNASSIGNED") {
      visibilityFilter = {
        AND: [{ assignedToId: null }, { assignees: { none: {} } }],
      };
    } else if (assignedToFilterParam) {
      visibilityFilter = {
        OR: [
          { assignedToId: assignedToFilterParam },
          { assignees: { some: { employeeId: assignedToFilterParam } } },
        ],
      };
    }

    const dateFilter =
      startDate || endDate
        ? {
            createdAt: {
              ...(startDate ? { gte: startDate } : {}),
              ...(endDate ? { lte: endDate } : {}),
            },
          }
        : {};

    const where = {
      deletedAt: null,
      ...visibilityFilter,
      ...dateFilter,
      ...(followUpOnly
        ? { nextFollowUpAt: { not: null } }
        : stage && FUNNEL_STAGES.includes(stage)
          ? { status: stage }
          : {}),
      ...(search
        ? {
            OR: [
              { fullName: { contains: search, mode: "insensitive" } },
              { phone: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
              { propertyName: { contains: search, mode: "insensitive" } },
              { leadNumber: { contains: search, mode: "insensitive" } },
              { location: { contains: search, mode: "insensitive" } },
              { propertyType: { contains: search, mode: "insensitive" } },
              { projectScope: { contains: search, mode: "insensitive" } },
              { notes: { contains: search, mode: "insensitive" } },
              { leadSubStatus: { contains: search, mode: "insensitive" } },
              { referralName: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const takeLimit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const [leads, grouped, followUpCount] = await Promise.all([
      prisma.lead.findMany({
        where,
        take: takeLimit,
        orderBy: followUpOnly ? { nextFollowUpAt: "asc" } : { createdAt: "desc" },
        include: {
          source: true,
          customer: true,
          assignedTo: { select: ASSIGNED_TO_SELECT },
          assignees: { include: { employee: { select: ASSIGNED_TO_SELECT } } },
          quotations: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } },
          stageHistory: { orderBy: { createdAt: "desc" }, take: 10 },
        },
      }),
      prisma.lead.groupBy({
        by: ["status"],
        where: { deletedAt: null, ...visibilityFilter, ...dateFilter },
        _count: { id: true },
      }),
      prisma.lead.count({
        where: {
          deletedAt: null,
          ...visibilityFilter,
          ...dateFilter,
          nextFollowUpAt: { not: null },
        },
      }),
    ]);

    const stageCounts = {};
    for (const s of FUNNEL_STAGES) stageCounts[s] = 0;
    for (const g of grouped) {
      if (stageCounts[g.status] !== undefined) stageCounts[g.status] = g._count.id;
    }

    const serialized = leads.map(serializeLead);
    res.json({ success: true, data: serialized, leads: serialized, stageCounts, followUpCount });
  } catch (err) {
    next(err);
  }
});

// ── 2. Stage-Specific Fetch Endpoints ────────────────────────────────────────
async function handleStageFetch(req, stage, res, next) {
  try {
    if (!FUNNEL_STAGES.includes(stage)) {
      return res.status(400).json({ success: false, message: "Invalid sales funnel stage." });
    }
    const isSuper = isSuperAdminUser(req);
    const visibilityFilter = isSuper
      ? {}
      : { assignedToId: req.user.employee?.id || "00000000-0000-0000-0000-000000000000" };
    const leads = await prisma.lead.findMany({
      where: { deletedAt: null, status: stage, ...visibilityFilter },
      orderBy: { createdAt: "desc" },
      include: {
        source: true,
        customer: true,
        assignedTo: { select: ASSIGNED_TO_SELECT },
        quotations: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } },
      },
    });
    const serialized = leads.map(serializeLead);
    res.json({ success: true, data: serialized, leads: serialized });
  } catch (err) {
    next(err);
  }
}

router.get("/new-leads", (req, res, next) => handleStageFetch(req, "NEW", res, next));
router.get("/qualified", (req, res, next) => handleStageFetch(req, "QUALIFIED", res, next));
router.get("/not-qualified", (req, res, next) => handleStageFetch(req, "NOT_QUALIFIED", res, next));
router.get("/floor-plan-updated", (req, res, next) => handleStageFetch(req, "FLOOR_PLAN_UPDATED", res, next));
router.get("/boq-shared", (req, res, next) => handleStageFetch(req, "BOQ_SHARED", res, next));
router.get("/negotiation", (req, res, next) => handleStageFetch(req, "NEGOTIATION", res, next));
router.get("/won", (req, res, next) => handleStageFetch(req, "WON", res, next));
router.get("/lost", (req, res, next) => handleStageFetch(req, "LOST", res, next));

router.get("/leads/stage/:stage", async (req, res, next) => {
  const stage = String(req.params.stage || "").toUpperCase();
  return handleStageFetch(req, stage, res, next);
});

// ── 3. Sales Funnel Reports ──────────────────────────────────────────────────
router.get("/reports", async (req, res, next) => {
  try {
    const startDate = req.query.startDate ? new Date(req.query.startDate) : null;
    const endDate = req.query.endDate ? new Date(req.query.endDate) : null;
    if (endDate) endDate.setHours(23, 59, 59, 999);

    const isSuper = isSuperAdminUser(req);
    const visibilityFilter = isSuper
      ? {}
      : { assignedToId: req.user.employee?.id || "00000000-0000-0000-0000-000000000000" };

    const where = {
      deletedAt: null,
      ...visibilityFilter,
      ...(startDate || endDate
        ? {
            createdAt: {
              ...(startDate ? { gte: startDate } : {}),
              ...(endDate ? { lte: endDate } : {}),
            },
          }
        : {}),
    };

    const leads = await prisma.lead.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { quotations: { where: { deletedAt: null } } },
    });

    const summary = {
      totalLeads: leads.length,
      newLeads: leads.filter((l) => l.status === "NEW").length,
      qualifiedLeads: leads.filter((l) => l.status === "QUALIFIED").length,
      notQualifiedLeads: leads.filter((l) => l.status === "NOT_QUALIFIED").length,
      floorPlansUploaded: leads.filter((l) => Boolean(l.floorPlanUrl) || l.status === "FLOOR_PLAN_UPDATED").length,
      boqsCreated: leads.filter((l) => (l.quotations && l.quotations.length > 0) || l.status === "BOQ_SHARED").length,
      presentationsShared: leads.filter((l) => Boolean(l.presentationSharedAt || l.presentationUrl)).length,
      negotiationLeads: leads.filter((l) => l.status === "NEGOTIATION").length,
      wonLeads: leads.filter((l) => l.status === "WON").length,
      lostLeads: leads.filter((l) => l.status === "LOST").length,
      totalBusinessValue: leads
        .filter((l) => l.status === "WON")
        .reduce((sum, l) => sum + Number(l.finalValue ?? l.estimatedBudget ?? 0), 0),
    };

    const records = leads.map((l) => ({
      "Lead ID": l.leadNumber || l.id,
      "Lead Name": l.fullName,
      Phone: l.phone,
      Email: l.email || "",
      Property: l.propertyName || "",
      Requirement: l.projectScope || "",
      Stage: l.status,
      "Estimated Value": Number(l.estimatedBudget || 0),
      "Final Value": Number(l.finalValue || 0),
      "Created Date": l.createdAt.toISOString().split("T")[0],
    }));

    res.json({ success: true, data: summary, summary, records });
  } catch (err) {
    next(err);
  }
});

// ── 4. Get Single Lead By ID ─────────────────────────────────────────────────
router.get("/leads/:id", async (req, res, next) => {
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: {
        source: true,
        customer: true,
        assignedTo: { select: ASSIGNED_TO_SELECT },
        quotations: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } },
        stageHistory: { orderBy: { createdAt: "desc" } },
      },
    });
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!isSuperAdminUser(req) && lead.assignedToId !== req.user.employee?.id) {
      return res.status(403).json({ success: false, message: "You can only access leads assigned to you." });
    }
    const serialized = serializeLead(lead);
    res.json({ success: true, data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

async function findDuplicateLead({ phone, email, excludeId = null }) {
  const cleanPhone = String(phone || "").trim();
  const digits = cleanPhone.replace(/\D/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const cleanEmail = String(email || "").trim().toLowerCase();

  const orClauses = [];
  if (cleanPhone) {
    orClauses.push({ phone: { equals: cleanPhone, mode: "insensitive" } });
  }
  if (last10 && last10.length >= 7) {
    orClauses.push({ phone: { endsWith: last10 } });
  }
  if (cleanEmail) {
    orClauses.push({ email: { equals: cleanEmail, mode: "insensitive" } });
  }
  if (orClauses.length === 0) return null;

  return prisma.lead.findFirst({
    where: {
      deletedAt: null,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      OR: orClauses,
    },
    select: {
      id: true,
      leadNumber: true,
      fullName: true,
      phone: true,
      email: true,
      status: true,
    },
  });
}

// ── 5. Create New Lead ───────────────────────────────────────────────────────
router.post("/leads", async (req, res, next) => {
  try {
    const fullName = (req.body.name || req.body.fullName || "").trim();
    const phone = (req.body.phone || "").trim();
    const cityVal = (req.body.city || req.body.location || "").trim() || null;
    if (!fullName || !phone || !cityVal) {
      return res.status(400).json({ success: false, message: "Lead name, phone number, and city are required." });
    }

    const duplicate = await findDuplicateLead({ phone, email: req.body.email });
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: `Duplicate lead not allowed: Phone/Email already exists under ${duplicate.leadNumber || duplicate.id} (${duplicate.fullName} — ${duplicate.status}).`,
        duplicateLead: duplicate,
      });
    }

    const leadNumber = await generateAhsLeadNumber(cityVal);
    const sourceId = await resolveLeadSourceId(req.body.leadSource || req.body.source);
    const projectTypesList = Array.isArray(req.body.projectTypes)
      ? req.body.projectTypes.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const projectScope =
      projectTypesList.length > 0
        ? projectTypesList.join(", ")
        : (req.body.projectScope || "").trim() || null;

    const created = await prisma.lead.create({
      data: {
        leadNumber,
        fullName,
        phone,
        email: (req.body.email || "").trim() || null,
        propertyName: (req.body.propertyDetails || req.body.propertyName || "").trim() || null,
        propertyType: (req.body.propertyType || "").trim() || null,
        location: cityVal,
        projectScope,
        notes: (req.body.requirement || req.body.notes || "").trim() || null,
        estimatedBudget: parseMoney(req.body.estimatedValue ?? req.body.estimatedBudget),
        sourceId,
        referralName: (req.body.referralName || "").trim() || null,
        leadSubStatus: (req.body.leadSubStatus || "Active").trim(),
        nextFollowUpAt: req.body.nextFollowUpAt ? new Date(req.body.nextFollowUpAt) : null,
        expectedMoveInDate: req.body.expectedMoveInDate ? new Date(req.body.expectedMoveInDate) : null,
        availability: (req.body.availability || "Weekends").trim(),
        status: "NEW",
        createdByName: req.user?.name || req.user?.email || "Admin",
        stageHistory: {
          create: {
            fromStage: null,
            toStage: "NEW",
            changedBy: req.user?.name || req.user?.email || "Admin",
            notes: "New lead created in Sales Funnel",
          },
        },
      },
      include: { source: true, customer: true, quotations: true },
    });

    await logAudit({ userId: req.user.id, action: "CREATE_FUNNEL_LEAD", entityType: "Lead", entityId: created.id });
    const serialized = serializeLead(created);
    res.status(201).json({ success: true, data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

// ── 6. Update Lead ───────────────────────────────────────────────────────────
router.put("/leads/:id", async (req, res, next) => {
  try {
    const existing = await prisma.lead.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!isSuperAdminUser(req) && existing.assignedToId !== req.user.employee?.id) {
      return res.status(403).json({ success: false, message: "You can only update leads assigned to you." });
    }

    const data = {};
    if (req.body.name !== undefined || req.body.fullName !== undefined) {
      data.fullName = (req.body.name || req.body.fullName || existing.fullName).trim();
    }
    if (req.body.phone !== undefined) data.phone = req.body.phone.trim();
    if (req.body.email !== undefined) data.email = (req.body.email || "").trim() || null;

    if (data.phone !== undefined || data.email !== undefined) {
      const duplicate = await findDuplicateLead({
        phone: data.phone !== undefined ? data.phone : existing.phone,
        email: data.email !== undefined ? data.email : existing.email,
        excludeId: existing.id,
      });
      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: `Duplicate lead not allowed: Phone/Email already exists under ${duplicate.leadNumber || duplicate.id} (${duplicate.fullName} — ${duplicate.status}).`,
          duplicateLead: duplicate,
        });
      }
    }
    if (req.body.propertyDetails !== undefined || req.body.propertyName !== undefined) {
      data.propertyName = (req.body.propertyDetails ?? req.body.propertyName ?? "").trim() || null;
    }
    if (req.body.propertyType !== undefined) {
      data.propertyType = (req.body.propertyType || "").trim() || null;
    }
    if (req.body.city !== undefined || req.body.location !== undefined) {
      data.location = (req.body.city ?? req.body.location ?? "").trim() || null;
    }
    if (req.body.projectTypes !== undefined) {
      const list = Array.isArray(req.body.projectTypes)
        ? req.body.projectTypes.map((s) => String(s).trim()).filter(Boolean)
        : [];
      data.projectScope = list.length > 0 ? list.join(", ") : null;
    } else if (req.body.projectScope !== undefined) {
      data.projectScope = (req.body.projectScope || "").trim() || null;
    }
    if (req.body.requirement !== undefined || req.body.notes !== undefined) {
      data.notes = (req.body.requirement ?? req.body.notes ?? "").trim() || null;
    }
    if (req.body.leadSource !== undefined || req.body.source !== undefined) {
      data.sourceId = await resolveLeadSourceId(req.body.leadSource ?? req.body.source);
    }
    if (req.body.referralName !== undefined) {
      data.referralName = (req.body.referralName || "").trim() || null;
    }
    if (req.body.leadSubStatus !== undefined) {
      data.leadSubStatus = (req.body.leadSubStatus || "Active").trim();
    }
    if (req.body.nextFollowUpAt !== undefined) {
      data.nextFollowUpAt = req.body.nextFollowUpAt ? new Date(req.body.nextFollowUpAt) : null;
    }
    if (req.body.expectedMoveInDate !== undefined) {
      data.expectedMoveInDate = req.body.expectedMoveInDate ? new Date(req.body.expectedMoveInDate) : null;
    }
    if (req.body.availability !== undefined) {
      data.availability = (req.body.availability || "Weekends").trim();
    }
    if (req.body.estimatedValue !== undefined || req.body.estimatedBudget !== undefined) {
      data.estimatedBudget = parseMoney(req.body.estimatedValue ?? req.body.estimatedBudget);
    }
    if (req.body.finalValue !== undefined) {
      data.finalValue = parseMoney(req.body.finalValue);
    }
    if (req.body.assignedToId !== undefined && isSuperAdminUser(req)) {
      data.assignedToId = req.body.assignedToId ? String(req.body.assignedToId).trim() : null;
    }

    const updated = await prisma.lead.update({
      where: { id: req.params.id },
      data,
      include: {
        source: true,
        customer: true,
        assignedTo: { select: ASSIGNED_TO_SELECT },
        quotations: { where: { deletedAt: null } },
        stageHistory: { orderBy: { createdAt: "desc" }, take: 30 },
      },
    });
    const serialized = serializeLead(updated);
    res.json({ success: true, data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

// ── 6b. Add Lead Remark (with User, Role, Stage & Timestamp History) ─────────
router.post("/leads/:id/remarks", async (req, res, next) => {
  try {
    const existing = await prisma.lead.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!isSuperAdminUser(req) && existing.assignedToId !== req.user.employee?.id) {
      return res.status(403).json({ success: false, message: "You can only add remarks to leads assigned to you." });
    }

    const remarkText = String(req.body.notes || req.body.remark || "").trim();
    if (!remarkText) {
      return res.status(400).json({ success: false, message: "Remark text is required." });
    }

    const actorName = req.user.employee?.fullName || req.user.name || req.user.email || "User";
    const actorRole = req.user.role || "TEAM";
    const changedBy = `${actorName} (${actorRole})`;

    const updated = await prisma.lead.update({
      where: { id: existing.id },
      data: {
        notes: remarkText,
        stageHistory: {
          create: {
            fromStage: existing.status,
            toStage: existing.status,
            changedBy,
            notes: remarkText,
          },
        },
      },
      include: {
        source: true,
        customer: true,
        assignedTo: { select: ASSIGNED_TO_SELECT },
        quotations: { where: { deletedAt: null } },
        stageHistory: { orderBy: { createdAt: "desc" }, take: 30 },
      },
    });
    const serialized = serializeLead(updated);
    res.json({ success: true, data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

// ── 7. Delete Lead (Soft Delete) ─────────────────────────────────────────────
router.delete("/leads/:id", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    await prisma.lead.update({
      where: { id: req.params.id },
      data: { deletedAt: new Date() },
    });
    await logAudit({ userId: req.user.id, action: "DELETE_FUNNEL_LEAD", entityType: "Lead", entityId: req.params.id });
    res.json({ success: true, message: "Lead deleted successfully." });
  } catch (err) {
    next(err);
  }
});

// ── 8. Update Lead Status (Manual Qualified / Not Qualified / Negotiation / WON / LOST) ──
router.patch("/leads/:id/status", async (req, res, next) => {
  try {
    const nextStatus = String(req.body.status || "").toUpperCase();
    if (!FUNNEL_STAGES.includes(nextStatus)) {
      return res.status(400).json({ success: false, message: "Invalid target status." });
    }

    const existing = await prisma.lead.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: { customer: true },
    });
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!isSuperAdminUser(req) && existing.assignedToId !== req.user.employee?.id) {
      return res.status(403).json({ success: false, message: "You can only update status for leads assigned to you." });
    }

    const actor = req.user?.name || req.user?.email || "Admin";
    const updated = await prisma.$transaction(async (tx) => {
      const updateData = {
        status: nextStatus,
        ...(nextStatus === "WON"
          ? {
              wonAt: new Date(),
              lostAt: null,
              convertedAt: new Date(),
              convertedByName: actor,
              finalValue: parseMoney(req.body.finalValue ?? existing.finalValue ?? existing.estimatedBudget),
            }
          : existing.status === "WON"
            ? { wonAt: null }
            : {}),
        ...(nextStatus === "LOST"
          ? { lostAt: new Date(), wonAt: null }
          : existing.status === "LOST"
            ? { lostAt: null }
            : {}),
      };

      // If WON and no Customer linked yet, create Customer automatically for DIP / CRM
      if (nextStatus === "WON" && !existing.customer) {
        await tx.customer.create({
          data: {
            leadId: existing.id,
            fullName: existing.fullName,
            phone: existing.phone,
            email: existing.email,
            address: existing.propertyName || existing.address || null,
            notes: `Converted from Sales Funnel (${existing.leadNumber || existing.id})`,
          },
        });
      }

      const lead = await tx.lead.update({
        where: { id: existing.id },
        data: updateData,
        include: { source: true, customer: true, assignedTo: { select: ASSIGNED_TO_SELECT }, quotations: { where: { deletedAt: null } } },
      });

      await tx.leadStageHistory.create({
        data: {
          leadId: existing.id,
          fromStage: existing.status,
          toStage: nextStatus,
          changedBy: actor,
          notes: req.body.notes || `Moved from ${existing.status} to ${nextStatus}`,
        },
      });

      return lead;
    });

    await logAudit({ userId: req.user.id, action: `FUNNEL_STAGE_${nextStatus}`, entityType: "Lead", entityId: existing.id });
    const serialized = serializeLead(updated);
    res.json({ success: true, data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

// ── 8b. Assign / Unassign Lead to One or Multiple Employees (Super Admin Only)
router.patch("/leads/:id/assign", requireRoles("SUPER_ADMIN"), async (req, res, next) => {
  try {
    const existing = await prisma.lead.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found." });

    const rawIds = Array.isArray(req.body.assignedToIds)
      ? req.body.assignedToIds
      : req.body.assignedToId
        ? [req.body.assignedToId]
        : [];
    const uniqueIds = [...new Set(rawIds.map((id) => String(id || "").trim()).filter(Boolean))];

    if (uniqueIds.length > 0) {
      const foundEmps = await prisma.employee.findMany({
        where: { id: { in: uniqueIds }, deletedAt: null },
        select: { id: true, fullName: true },
      });
      if (foundEmps.length !== uniqueIds.length) {
        return res.status(404).json({ success: false, message: "One or more selected employees were not found." });
      }
    }

    const primaryAssignedToId = uniqueIds[0] || null;
    const updated = await prisma.$transaction(async (tx) => {
      await tx.leadAssignee.deleteMany({ where: { leadId: existing.id } });
      if (uniqueIds.length > 0) {
        await tx.leadAssignee.createMany({
          data: uniqueIds.map((employeeId) => ({ leadId: existing.id, employeeId })),
          skipDuplicates: true,
        });
      }
      return tx.lead.update({
        where: { id: existing.id },
        data: { assignedToId: primaryAssignedToId },
        include: {
          source: true,
          customer: true,
          assignedTo: { select: ASSIGNED_TO_SELECT },
          assignees: { include: { employee: { select: ASSIGNED_TO_SELECT } } },
          quotations: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } },
          stageHistory: { orderBy: { createdAt: "desc" }, take: 30 },
        },
      });
    });

    await logAudit({
      userId: req.user.id,
      action: uniqueIds.length > 0 ? "FUNNEL_LEAD_ASSIGNED" : "FUNNEL_LEAD_UNASSIGNED",
      entityType: "Lead",
      entityId: existing.id,
    });

    try {
      const dashboardRouter = require("./dashboardRoutes");
      if (typeof dashboardRouter.invalidateDashboardCache === "function") {
        dashboardRouter.invalidateDashboardCache();
      }
    } catch {
      // ignore
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("lead_assigned", {
        leadId: existing.id,
        previousAssignedToId: existing.assignedToId || null,
        assignedToId: primaryAssignedToId,
        assignedToIds: uniqueIds,
      });
      io.emit("sales_funnel_updated", { leadId: existing.id });
      io.emit("dashboard_updated", { type: "lead_assigned", leadId: existing.id });
    }

    const serialized = serializeLead(updated);
    res.json({ success: true, data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

// ── 9. Upload Floor Plan (Auto-moves QUALIFIED -> FLOOR_PLAN_UPDATED) ────────
router.post("/leads/:id/floor-plan", floorPlanUpload.single("file"), async (req, res, next) => {
  try {
    const existing = await prisma.lead.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!canAccessLead(req, existing)) {
      return res.status(403).json({ success: false, message: "You can only upload floor plans for leads assigned to you." });
    }
    if (!req.file) return res.status(400).json({ success: false, message: "Floor plan file (PDF, JPG, JPEG, PNG) is required." });

    const fileUrl = persistUploadedFile(req.file, `/uploads/sales-funnel/${req.file.filename}`);
    const actor = req.user?.name || req.user?.email || "Admin";

    const updated = await prisma.$transaction(async (tx) => {
      const lead = await tx.lead.update({
        where: { id: existing.id },
        data: {
          floorPlanUrl: fileUrl,
          floorPlanName: req.file.originalname,
          status: "FLOOR_PLAN_UPDATED",
        },
        include: { customer: true, quotations: { where: { deletedAt: null } } },
      });

      await tx.leadStageHistory.create({
        data: {
          leadId: existing.id,
          fromStage: existing.status,
          toStage: "FLOOR_PLAN_UPDATED",
          changedBy: actor,
          notes: `Floor plan uploaded: ${req.file.originalname}`,
        },
      });

      return lead;
    });

    await logAudit({ userId: req.user.id, action: "UPLOAD_FLOOR_PLAN", entityType: "Lead", entityId: existing.id });
    const serialized = serializeLead(updated);
    res.json({ success: true, message: "Floor plan uploaded. Lead moved to Floor Plan Updated.", data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

// ── 10. Create / Upload Presentation (PDF, PPT, PPTX) ────────────────────────
router.post("/leads/:id/presentation", presentationUpload.single("file"), async (req, res, next) => {
  try {
    const existing = await prisma.lead.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!canAccessLead(req, existing)) {
      return res.status(403).json({ success: false, message: "You can only update presentations for leads assigned to you." });
    }

    const fileUrl = req.file
      ? persistUploadedFile(req.file, `/uploads/sales-funnel/${req.file.filename}`)
      : existing.presentationUrl;
    const fileName = req.file ? req.file.originalname : req.body.presentationName || existing.presentationName || "Presentation Deck";

    const updated = await prisma.lead.update({
      where: { id: existing.id },
      data: {
        presentationUrl: fileUrl,
        presentationName: fileName,
        presentationNotes: req.body.presentationNotes !== undefined ? req.body.presentationNotes : existing.presentationNotes,
      },
      include: { customer: true, quotations: { where: { deletedAt: null } } },
    });

    await logAudit({ userId: req.user.id, action: "SAVE_PRESENTATION", entityType: "Lead", entityId: existing.id });
    const serialized = serializeLead(updated);
    res.json({ success: true, message: "Presentation saved.", data: serialized, lead: serialized });
  } catch (err) {
    next(err);
  }
});

// ── 11. Separate BOQ Share & Presentation Share Actions ──────────────────────
router.post("/leads/:id/share-boq", async (req, res, next) => {
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: { quotations: { where: { deletedAt: null }, orderBy: { createdAt: "desc" } } },
    });
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!canAccessLead(req, lead)) {
      return res.status(403).json({ success: false, message: "You can only share BOQs for leads assigned to you." });
    }

    const boq = lead.quotations[0];
    let emailSent = false;
    if (lead.email && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      const nodemailer = require("nodemailer");
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: lead.email,
        subject: `[ARU HOME SOLUTIONS] BOQ Proposal ${boq?.quoteNumber || ""} - ${lead.propertyName || lead.fullName}`,
        text: `Dear ${lead.fullName},\n\nPlease find your BOQ details (${boq?.quoteNumber || "Quotation"} - Amount: ₹${Number(boq?.grandTotal || 0).toLocaleString("en-IN")}) from ARU HOME SOLUTIONS.\n\nRegards,\nARU HOME SOLUTIONS`,
      });
      emailSent = true;
    }

    await logAudit({ userId: req.user.id, action: "SHARE_BOQ", entityType: "Lead", entityId: lead.id });
    res.json({
      success: true,
      emailSent,
      message: emailSent ? `BOQ shared via email to ${lead.email}.` : "BOQ share recorded (configure SMTP to auto-email).",
    });
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/share-presentation", async (req, res, next) => {
  try {
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!canAccessLead(req, lead)) {
      return res.status(403).json({ success: false, message: "You can only share presentations for leads assigned to you." });
    }

    let emailSent = false;
    if (lead.email && process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      const nodemailer = require("nodemailer");
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: lead.email,
        subject: `[ARU HOME SOLUTIONS] Design Presentation - ${lead.propertyName || lead.fullName}`,
        text: `Dear ${lead.fullName},\n\nPlease review our interior design presentation (${lead.presentationName || "Design Presentation"}) from ARU HOME SOLUTIONS.\n\n${lead.presentationNotes || ""}\n\nRegards,\nARU HOME SOLUTIONS`,
      });
      emailSent = true;
    }

    const updated = await prisma.lead.update({
      where: { id: lead.id },
      data: { presentationSharedAt: new Date() },
      include: { customer: true, quotations: { where: { deletedAt: null } } },
    });

    await logAudit({ userId: req.user.id, action: "SHARE_PRESENTATION", entityType: "Lead", entityId: lead.id });
    res.json({
      success: true,
      emailSent,
      message: emailSent ? `Presentation shared via email to ${lead.email}.` : "Presentation marked as shared.",
      data: serializeLead(updated),
    });
  } catch (err) {
    next(err);
  }
});

// ── 12. Move WON Lead to DIP (Design & Interior Project) ─────────────────────
router.post("/leads/:id/move-to-dip", async (req, res, next) => {
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: { customer: true },
    });
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found." });
    if (!canAccessLead(req, lead)) {
      return res.status(403).json({ success: false, message: "You can only move leads assigned to you." });
    }

    const actor = req.user?.name || req.user?.email || "Admin";
    const result = await prisma.$transaction(async (tx) => {
      let customer = lead.customer;
      if (!customer) {
        customer = await tx.customer.create({
          data: {
            leadId: lead.id,
            fullName: lead.fullName,
            phone: lead.phone,
            email: lead.email,
            address: lead.propertyName || lead.address || null,
            notes: `Moved to Projects Management from Sales Funnel (${lead.leadNumber || lead.id})`,
          },
        });
      }

      const projectName = `${lead.propertyName || lead.fullName} — Interior Project`;
      let project = await tx.project.findFirst({
        where: { customerId: customer.id, name: projectName, deletedAt: null },
      });
      if (!project) {
        project = await tx.project.create({
          data: {
            name: projectName,
            customerId: customer.id,
            location: lead.propertyName || lead.location || lead.address || null,
            description: lead.projectScope || lead.notes || null,
            budget: lead.finalValue || lead.estimatedBudget || 0,
            status: "DESIGN",
          },
        });
      }

      await tx.leadStageHistory.create({
        data: {
          leadId: lead.id,
          fromStage: lead.status,
          toStage: "PROJECTS_MANAGEMENT",
          changedBy: actor,
          notes: `Moved to Projects Management (${project.name})`,
        },
      });

      return { customer, project };
    });

    await logAudit({ userId: req.user.id, action: "MOVE_TO_PROJECTS_MANAGEMENT", entityType: "Lead", entityId: lead.id });
    res.json({
      success: true,
      message: `${lead.fullName} moved to Projects Management (${result.project.name}).`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
