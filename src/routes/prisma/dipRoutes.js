const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { logAudit } = require("../../utils/auditLogger");
const { persistUploadedFile } = require("../../utils/fileStorage");

const router = express.Router();
router.use(requireAuth);

const DIP_STAGES = [
  { stageNumber: 1, stageName: "Site Measurements / DIP Leads" },
  { stageNumber: 2, stageName: "Space Planning & Layouts" },
  { stageNumber: 3, stageName: "Mood Board / Design Presentation" },
  { stageNumber: 4, stageName: "3D Renders" },
  { stageNumber: 5, stageName: "Civil Drawings" },
  { stageNumber: 6, stageName: "Elevation Drawings" },
  { stageNumber: 7, stageName: "Site Validation" },
  { stageNumber: 8, stageName: "Design Docket" },
];

const dipUploadDir = path.join(process.cwd(), "uploads", "dip");
if (!fs.existsSync(dipUploadDir)) fs.mkdirSync(dipUploadDir, { recursive: true });

const dipStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, dipUploadDir),
  filename: (_req, file, cb) => {
    const safe = `${Date.now()}-${Math.round(Math.random() * 1e6)}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    cb(null, safe);
  },
});

const dipUpload = multer({
  storage: dipStorage,
  limits: { fileSize: 25 * 1024 * 1024 },
});

function computeDurationMinutes(start, end) {
  if (!start || !end) return null;
  const diff = Math.max(0, Math.round((new Date(end) - new Date(start)) / 60000));
  return diff;
}

// ── 1. Get DIP Board (7 Counters + 10 Stages + Filtered Projects) ────────────
router.get("/board", async (req, res, next) => {
  try {
    const search = (req.query.search || "").trim().toLowerCase();
    const statusFilter = String(req.query.status || "ALL").toUpperCase();

    const allProjects = await prisma.project.findMany({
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
            lead: { select: { leadNumber: true } },
          },
        },
        projectManager: { select: { id: true, fullName: true } },
        dipStages: { orderBy: { stageNumber: "asc" } },
        dipDocuments: { orderBy: { createdAt: "desc" } },
      },
    });

    // Ensure every project has an active DipStageRecord for its current dipStage
    for (const p of allProjects) {
      const stageNum = Math.min(DIP_STAGES.length, Math.max(1, p.dipStage || 1));
      const hasCurrent = p.dipStages.some((s) => s.stageNumber === stageNum);
      if (!hasCurrent) {
        const meta = DIP_STAGES.find((s) => s.stageNumber === stageNum) || DIP_STAGES[0];
        const createdRec = await prisma.dipStageRecord.create({
          data: {
            projectId: p.id,
            stageNumber: stageNum,
            stageName: meta.stageName,
            status: p.dipStatus || "PENDING",
            assignedToName: p.projectManager?.fullName || null,
            startedAt: p.createdAt,
          },
        });
        p.dipStages.push(createdRec);
      }
    }

    const summary = {
      totalLeads: allProjects.length,
      spacePlanning: allProjects.filter((p) => (p.dipStage || 1) === 2).length,
      awaitingApproval: allProjects.filter((p) => p.dipStatus === "AWAITING_APPROVAL").length,
      rejected: allProjects.filter((p) => p.dipStatus === "REJECTED").length,
      inProgress: allProjects.filter((p) => (p.dipStage || 1) >= 2 && (p.dipStage || 1) < DIP_STAGES.length).length,
      docketsReady: allProjects.filter((p) => (p.dipStage || 1) === DIP_STAGES.length).length,
      followUpSchedule: allProjects.filter((p) => Boolean(p.nextFollowUpAt)).length,
    };

    const filtered = allProjects.filter((p) => {
      const leadNum = p.customer?.lead?.leadNumber || "";
      const matchesSearch =
        !search ||
        (p.name || "").toLowerCase().includes(search) ||
        (p.customer?.fullName || "").toLowerCase().includes(search) ||
        (p.location || "").toLowerCase().includes(search) ||
        leadNum.toLowerCase().includes(search) ||
        p.id.toLowerCase().includes(search);

      const st = String(p.dipStatus || "PENDING").toUpperCase();
      const matchesStatus =
        statusFilter === "ALL" ||
        (statusFilter === "PENDING" && st === "PENDING") ||
        (statusFilter === "AWAITING" && st === "AWAITING_APPROVAL") ||
        (statusFilter === "COMPLETED" && (st === "COMPLETED" || ((p.dipStage || 1) === DIP_STAGES.length && st === "APPROVED"))) ||
        (statusFilter === "REJECTED" && st === "REJECTED") ||
        (statusFilter === "FOLLOW_UP" && Boolean(p.nextFollowUpAt));

      return matchesSearch && matchesStatus;
    });

    const mapCard = (p, stMeta) => {
      const currentRec = p.dipStages.find((s) => s.stageNumber === stMeta.stageNumber) || null;
      const stageDocs = p.dipDocuments.filter((d) => d.stageNumber === stMeta.stageNumber);
      const displayId = p.customer?.lead?.leadNumber || p.id.slice(0, 8);
      return {
        id: p.id,
        displayId,
        name: p.name,
        customerName: p.customer?.fullName || "—",
        customerPhone: p.customer?.phone || "",
        location: p.location || p.customer?.address || "—",
        currentStageNumber: stMeta.stageNumber,
        currentStageName: stMeta.stageName,
        status: p.dipStatus || currentRec?.status || "PENDING",
        assignedToName: currentRec?.assignedToName || p.projectManager?.fullName || "Unassigned",
        startedAt: currentRec?.startedAt || p.createdAt,
        submittedAt: currentRec?.submittedAt || null,
        approvedAt: currentRec?.approvedAt || null,
        rejectedAt: currentRec?.rejectedAt || null,
        measurementDate: p.measurementDate || null,
        nextFollowUpAt: p.nextFollowUpAt || null,
        walkthroughDone: Boolean(p.walkthroughDone),
        remarks: currentRec?.remarks || "",
        durationMinutes:
          currentRec?.durationMinutes ??
          computeDurationMinutes(currentRec?.startedAt || p.createdAt, new Date()),
        documents: stageDocs,
        stageHistory: p.dipStages,
        allDocuments: p.dipDocuments,
      };
    };

    const stages = DIP_STAGES.map((stMeta) => {
      const cards = filtered
        .filter((p) => (p.dipStage || 1) === stMeta.stageNumber)
        .map((p) => mapCard(p, stMeta));
      return { ...stMeta, projects: cards };
    });

    const followUpProjects = allProjects
      .filter((p) => {
        if (!p.nextFollowUpAt) return false;
        return (
          !search ||
          (p.name || "").toLowerCase().includes(search) ||
          (p.customer?.fullName || "").toLowerCase().includes(search) ||
          (p.location || "").toLowerCase().includes(search) ||
          p.id.toLowerCase().includes(search)
        );
      })
      .sort((a, b) => new Date(a.nextFollowUpAt) - new Date(b.nextFollowUpAt))
      .map((p) => {
        const stMeta = DIP_STAGES.find((s) => s.stageNumber === (p.dipStage || 1)) || DIP_STAGES[0];
        return mapCard(p, stMeta);
      });

    res.json({ success: true, data: { stagesDef: DIP_STAGES, summary, stages, followUpProjects } });
  } catch (err) {
    next(err);
  }
});

// ── 2. Get Single Project DIP Details ────────────────────────────────────────
router.get("/projects/:id", async (req, res, next) => {
  try {
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: {
        customer: true,
        projectManager: { select: { id: true, fullName: true } },
        dipStages: { orderBy: { stageNumber: "asc" } },
        dipDocuments: { orderBy: { createdAt: "desc" } },
      },
    });
    if (!project) return res.status(404).json({ success: false, message: "Project not found." });
    res.json({ success: true, data: project });
  } catch (err) {
    next(err);
  }
});

// ── 3. Upload Document to Current Stage ──────────────────────────────────────
router.post("/projects/:id/documents", dipUpload.single("file"), async (req, res, next) => {
  try {
    const project = await prisma.project.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!project) return res.status(404).json({ success: false, message: "Project not found." });
    if (!req.file) return res.status(400).json({ success: false, message: "Document file is required." });

    const stageNumber = Number(req.body.stageNumber || project.dipStage || 1);
    const fileUrl = persistUploadedFile(req.file, `/uploads/dip/${req.file.filename}`);
    const doc = await prisma.dipDocument.create({
      data: {
        projectId: project.id,
        stageNumber,
        fileUrl,
        fileName: req.file.originalname,
        uploadedBy: req.user?.name || req.user?.email || "Admin",
      },
    });

    await logAudit({ userId: req.user.id, action: "UPLOAD_DIP_DOCUMENT", entityType: "Project", entityId: project.id });
    res.status(201).json({ success: true, data: doc });
  } catch (err) {
    next(err);
  }
});

// ── 4. Stage Workflow Actions (ASSIGN / REMARKS / SUBMIT / APPROVE / REJECT) ─
router.patch("/projects/:id/stage", async (req, res, next) => {
  try {
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: { dipStages: true },
    });
    if (!project) return res.status(404).json({ success: false, message: "Project not found." });

    const action = String(req.body.action || "").toUpperCase();
    const currentStageNum = Math.min(10, Math.max(1, project.dipStage || 1));
    const currentMeta = DIP_STAGES.find((s) => s.stageNumber === currentStageNum) || DIP_STAGES[0];
    const actor = req.user?.name || req.user?.email || "Admin";
    const now = new Date();

    if (action === "APPROVE" || action === "REJECT" || action === "ORDER_RAISED" || action === "BACK") {
      const isAuthorized = req.userRoleNames.some((r) => ["SUPER_ADMIN", "ADMIN", "MANAGER", "DESIGNER", "SUPERVISOR"].includes(r));
      if (!isAuthorized) {
        return res.status(403).json({ success: false, message: "Not authorized to approve or reject DIP stages." });
      }
    }
    if (action === "BACK" && currentStageNum <= 1) {
      return res.status(400).json({ success: false, message: "Already at the first DIP stage." });
    }

    const updated = await prisma.$transaction(async (tx) => {
      let rec = await tx.dipStageRecord.findUnique({
        where: { projectId_stageNumber: { projectId: project.id, stageNumber: currentStageNum } },
      });
      if (!rec) {
        rec = await tx.dipStageRecord.create({
          data: {
            projectId: project.id,
            stageNumber: currentStageNum,
            stageName: currentMeta.stageName,
            status: "PENDING",
            startedAt: project.createdAt,
          },
        });
      }

      if (action === "WALKTHROUGH") {
        await tx.project.update({
          where: { id: project.id },
          data: { walkthroughDone: req.body.walkthroughDone !== undefined ? Boolean(req.body.walkthroughDone) : !project.walkthroughDone },
        });
      } else if (action === "DATES") {
        await tx.project.update({
          where: { id: project.id },
          data: {
            ...(req.body.measurementDate !== undefined
              ? { measurementDate: req.body.measurementDate ? new Date(req.body.measurementDate) : null }
              : {}),
            ...(req.body.nextFollowUpAt !== undefined
              ? { nextFollowUpAt: req.body.nextFollowUpAt ? new Date(req.body.nextFollowUpAt) : null }
              : {}),
          },
        });
      } else if (action === "ASSIGN") {
        await tx.dipStageRecord.update({
          where: { id: rec.id },
          data: { assignedToName: (req.body.assignedToName || "").trim() || null },
        });
      } else if (action === "REMARKS") {
        await tx.dipStageRecord.update({
          where: { id: rec.id },
          data: { remarks: req.body.remarks ?? "" },
        });
      } else if (action === "SUBMIT") {
        await tx.dipStageRecord.update({
          where: { id: rec.id },
          data: {
            status: "AWAITING_APPROVAL",
            submittedAt: now,
            remarks: req.body.remarks !== undefined ? req.body.remarks : rec.remarks,
            actionBy: actor,
          },
        });
        await tx.project.update({
          where: { id: project.id },
          data: { dipStatus: "AWAITING_APPROVAL" },
        });
      } else if (action === "APPROVE") {
        const duration = computeDurationMinutes(rec.startedAt, now);
        await tx.dipStageRecord.update({
          where: { id: rec.id },
          data: {
            status: "APPROVED",
            approvedAt: now,
            actionBy: actor,
            remarks: req.body.remarks !== undefined ? req.body.remarks : rec.remarks,
            durationMinutes: duration,
          },
        });

        if (currentStageNum < DIP_STAGES.length) {
          const nextStageNum = currentStageNum + 1;
          const nextMeta = DIP_STAGES.find((s) => s.stageNumber === nextStageNum);
          await tx.project.update({
            where: { id: project.id },
            data: {
              dipStage: nextStageNum,
              dipStatus: "PENDING",
              progressPercent: Math.round((currentStageNum / 10) * 100),
            },
          });
          await tx.dipStageRecord.upsert({
            where: { projectId_stageNumber: { projectId: project.id, stageNumber: nextStageNum } },
            update: { status: "PENDING", startedAt: now, assignedToName: rec.assignedToName },
            create: {
              projectId: project.id,
              stageNumber: nextStageNum,
              stageName: nextMeta.stageName,
              status: "PENDING",
              assignedToName: rec.assignedToName,
              startedAt: now,
            },
          });
        } else {
          await tx.project.update({
            where: { id: project.id },
            data: { dipStatus: "COMPLETED", progressPercent: 100 },
          });
        }
      } else if (action === "REJECT") {
        const duration = computeDurationMinutes(rec.startedAt, now);
        await tx.dipStageRecord.update({
          where: { id: rec.id },
          data: {
            status: "REJECTED",
            rejectedAt: now,
            actionBy: actor,
            remarks: req.body.remarks !== undefined ? req.body.remarks : rec.remarks,
            durationMinutes: duration,
          },
        });
        await tx.project.update({
          where: { id: project.id },
          data: { dipStatus: "REJECTED" },
        });
      } else if (action === "ORDER_RAISED") {
        const duration = computeDurationMinutes(rec.startedAt, now);
        await tx.dipStageRecord.update({
          where: { id: rec.id },
          data: {
            status: "APPROVED",
            approvedAt: now,
            actionBy: actor,
            remarks: req.body.remarks || rec.remarks || "Order Raised & Moved to Projects Management",
            durationMinutes: duration,
          },
        });
        await tx.project.update({
          where: { id: project.id },
          data: {
            dipStatus: "COMPLETED",
            status: "EXECUTION",
            progressPercent: 100,
          },
        });
      } else if (action === "BACK") {
        const prevStageNum = currentStageNum - 1;
        const prevMeta = DIP_STAGES.find((s) => s.stageNumber === prevStageNum) || DIP_STAGES[0];
        await tx.dipStageRecord.update({
          where: { id: rec.id },
          data: {
            status: "PENDING",
            remarks: req.body.remarks !== undefined ? req.body.remarks : rec.remarks,
          },
        });
        await tx.dipStageRecord.upsert({
          where: { projectId_stageNumber: { projectId: project.id, stageNumber: prevStageNum } },
          update: {
            status: "PENDING",
            approvedAt: null,
            rejectedAt: null,
            actionBy: actor,
            remarks: req.body.remarks || `Moved back from Stage ${currentStageNum}`,
          },
          create: {
            projectId: project.id,
            stageNumber: prevStageNum,
            stageName: prevMeta.stageName,
            status: "PENDING",
            assignedToName: rec.assignedToName,
            startedAt: now,
          },
        });
        await tx.project.update({
          where: { id: project.id },
          data: {
            dipStage: prevStageNum,
            dipStatus: "PENDING",
            progressPercent: Math.round(((prevStageNum - 1) / DIP_STAGES.length) * 100),
          },
        });
      }

      return tx.project.findFirst({
        where: { id: project.id },
        include: {
          customer: true,
          dipStages: { orderBy: { stageNumber: "asc" } },
          dipDocuments: { orderBy: { createdAt: "desc" } },
        },
      });
    });

    await logAudit({ userId: req.user.id, action: `DIP_${action || "UPDATE"}`, entityType: "Project", entityId: project.id });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

// ── 5. Delete Stage Document ─────────────────────────────────────────────────
router.delete("/projects/:id/documents/:docId", async (req, res, next) => {
  try {
    const doc = await prisma.dipDocument.findFirst({
      where: { id: req.params.docId, projectId: req.params.id },
    });
    if (!doc) return res.status(404).json({ success: false, message: "Document not found." });

    await prisma.dipDocument.delete({ where: { id: doc.id } });
    if (doc.fileUrl && doc.fileUrl.startsWith("/uploads/dip/")) {
      const diskPath = path.join(dipUploadDir, path.basename(doc.fileUrl));
      fs.unlink(diskPath, () => {});
    }

    await logAudit({ userId: req.user.id, action: "DELETE_DIP_DOCUMENT", entityType: "Project", entityId: req.params.id });
    res.json({ success: true, message: "Document deleted." });
  } catch (err) {
    next(err);
  }
});

// ── 6. Delete DIP Project (Soft Delete) ──────────────────────────────────────
router.delete("/projects/:id", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, deletedAt: null },
    });
    if (!project) return res.status(404).json({ success: false, message: "Project not found." });

    await prisma.project.update({
      where: { id: project.id },
      data: { deletedAt: new Date() },
    });

    await logAudit({ userId: req.user.id, action: "DELETE_DIP_PROJECT", entityType: "Project", entityId: project.id });
    res.json({ success: true, message: "DIP project deleted." });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
