const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { Prisma } = require("@prisma/client");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { parsePagination, buildPageMeta } = require("../../utils/pagination");
const { logAudit } = require("../../utils/auditLogger");
const { persistUploadedFile } = require("../../utils/fileStorage");

const router = express.Router();
router.use(requireAuth);

const workflowUploadDir = path.join(process.cwd(), "uploads", "projects-workflow");
if (!fs.existsSync(workflowUploadDir)) fs.mkdirSync(workflowUploadDir, { recursive: true });

const workflowStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, workflowUploadDir),
  filename: (_req, file, cb) => {
    const safe = `${Date.now()}-${Math.round(Math.random() * 1e6)}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    cb(null, safe);
  },
});

const workflowUpload = multer({
  storage: workflowStorage,
  limits: { fileSize: 25 * 1024 * 1024 },
});

const PRODUCTION_TASKS = [
  "Order Received",
  "Final Site Validation",
  "Material Finish Confirmation",
  "Hardware & Accessories Confirmation",
  "Electric Material Confirmation",
  "In Production",
  "Ready to Dispatch",
];

const SITE_TASKS = [
  "Approval Drawing Received",
  "Scope of Work Verification",
  "Society Permission & Approval",
  "Material Received",
  "On-Site Work Progress",
  "Snaglist",
  "Cleaning / Handover",
];

// ── Projects, Milestones & Documents ─────────────────────────────────────────
router.get("/projects", async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const where = { deletedAt: null, ...(req.query.status ? { status: req.query.status } : {}) };
    const [items, total] = await Promise.all([
      prisma.project.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: {
          customer: { select: { id: true, fullName: true } },
          projectManager: { select: { id: true, fullName: true } },
          milestones: true,
          _count: { select: { tasks: true, members: true, documents: true } },
        },
      }),
      prisma.project.count({ where }),
    ]);
    res.json({ success: true, data: items, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.post("/projects", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const project = await prisma.project.create({
      data: {
        name: req.body.name,
        description: req.body.description || null,
        customerId: req.body.customerId,
        projectManagerId: req.body.projectManagerId || null,
        location: req.body.location || null,
        budget: req.body.budget || 0,
        startDate: req.body.startDate ? new Date(req.body.startDate) : null,
        deadline: req.body.deadline ? new Date(req.body.deadline) : null,
      },
    });
    res.status(201).json({ success: true, data: project });
  } catch (err) {
    next(err);
  }
});

router.put("/projects/:id", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const updated = await prisma.project.update({
      where: { id: req.params.id },
      data: {
        ...(req.body.name !== undefined ? { name: req.body.name } : {}),
        ...(req.body.location !== undefined ? { location: req.body.location || null } : {}),
        ...(req.body.description !== undefined ? { description: req.body.description || null } : {}),
        ...(req.body.customerId ? { customerId: req.body.customerId } : {}),
        ...(req.body.budget !== undefined ? { budget: req.body.budget || 0 } : {}),
      },
      include: { customer: true },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.post("/projects/:id/milestones", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const milestone = await prisma.projectMilestone.create({
      data: {
        projectId: req.params.id,
        title: req.body.title,
        dueDate: req.body.dueDate ? new Date(req.body.dueDate) : null,
      },
    });
    res.status(201).json({ success: true, data: milestone });
  } catch (err) {
    next(err);
  }
});

router.post("/projects/:id/documents", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const doc = await prisma.projectDocument.create({
      data: {
        projectId: req.params.id,
        title: req.body.title,
        fileUrl: req.body.fileUrl,
        uploadedBy: req.user.name,
      },
    });
    res.status(201).json({ success: true, data: doc });
  } catch (err) {
    next(err);
  }
});

// ── Tasks, Assignments & Comments ────────────────────────────────────────────
router.get("/tasks", async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const isEmployeeOnly = req.userRoleNames.includes("EMPLOYEE") && req.userRoleNames.length === 1;
    const where = {
      deletedAt: null,
      ...(isEmployeeOnly && req.user.employee?.id
        ? { assignments: { some: { employeeId: req.user.employee.id } } }
        : {}),
      ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
      ...(req.query.status ? { status: req.query.status } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.task.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: {
          project: { select: { id: true, name: true } },
          assignments: { include: { employee: { select: { id: true, fullName: true } } } },
          comments: { include: { author: { select: { fullName: true } } } },
        },
      }),
      prisma.task.count({ where }),
    ]);
    res.json({ success: true, data: items, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.post("/tasks", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const assigneeIds = Array.isArray(req.body.assigneeIds) ? req.body.assigneeIds : [];
    const task = await prisma.task.create({
      data: {
        title: req.body.title,
        description: req.body.description || null,
        projectId: req.body.projectId || null,
        priority: req.body.priority || "MEDIUM",
        startDate: req.body.startDate ? new Date(req.body.startDate) : null,
        dueDate: req.body.dueDate ? new Date(req.body.dueDate) : null,
        assignments: assigneeIds.length > 0 ? { create: assigneeIds.map((employeeId) => ({ employeeId })) } : undefined,
      },
      include: { assignments: true },
    });
    res.status(201).json({ success: true, data: task });
  } catch (err) {
    next(err);
  }
});

router.patch("/tasks/:id/status", async (req, res, next) => {
  try {
    const updated = await prisma.task.update({
      where: { id: req.params.id },
      data: {
        status: req.body.status,
        completedAt: req.body.status === "COMPLETED" ? new Date() : null,
      },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.post("/tasks/:id/comments", async (req, res, next) => {
  try {
    const comment = await prisma.taskComment.create({
      data: {
        taskId: req.params.id,
        authorId: req.user.employee?.id || null,
        comment: req.body.comment,
      },
    });
    res.status(201).json({ success: true, data: comment });
  } catch (err) {
    next(err);
  }
});

// ── Projects Management (50/50 Production & Site Workflow + Photos) ──────────
router.get("/projects/:id/workflow", async (req, res, next) => {
  try {
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: { customer: true },
    });
    if (!project) return res.status(404).json({ success: false, message: "Project not found." });

    const defaultTasks = [
      ...PRODUCTION_TASKS.map((taskName, idx) => ({
        projectId: project.id,
        section: "PRODUCTION",
        sortOrder: idx + 1,
        taskName,
      })),
      ...SITE_TASKS.map((taskName, idx) => ({
        projectId: project.id,
        section: "SITE",
        sortOrder: idx + 1,
        taskName,
      })),
    ];

    await prisma.projectWorkflowTask.createMany({
      data: defaultTasks,
      skipDuplicates: true,
    });

    const [tasks, photos] = await Promise.all([
      prisma.projectWorkflowTask.findMany({
        where: { projectId: project.id },
        orderBy: [{ section: "asc" }, { sortOrder: "asc" }],
      }),
      prisma.projectSitePhoto.findMany({
        where: { projectId: project.id },
        orderBy: { capturedAt: "asc" },
      }),
    ]);

    const productionTasks = tasks.filter((t) => t.section === "PRODUCTION");
    const siteTasks = tasks.filter((t) => t.section === "SITE");
    const approvedTasks = tasks.filter((t) => t.status === "APPROVED").length;
    const pendingTasks = tasks.filter((t) => t.status === "PENDING").length;
    const rejectedTasks = tasks.filter((t) => t.status === "REJECTED").length;
    const productionApproved = productionTasks.filter((t) => t.status === "APPROVED").length;
    const siteApproved = siteTasks.filter((t) => t.status === "APPROVED").length;

    res.json({
      success: true,
      data: {
        project,
        productionTasks,
        siteTasks,
        photos: photos.map((p) => ({
          ...p,
          latitude: p.latitude !== null ? Number(p.latitude) : null,
          longitude: p.longitude !== null ? Number(p.longitude) : null,
        })),
        summary: {
          totalTasks: 14,
          approvedTasks,
          pendingTasks,
          rejectedTasks,
          productionApproved,
          siteApproved,
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

router.patch("/projects/:id/workflow/tasks/:taskId", async (req, res, next) => {
  try {
    const existing = await prisma.projectWorkflowTask.findFirst({
      where: { id: req.params.taskId, projectId: req.params.id },
    });
    if (!existing) return res.status(404).json({ success: false, message: "Task not found for this project." });

    const data = {};
    if (req.body.remarks !== undefined) data.remarks = req.body.remarks;
    if (req.body.expectedDate !== undefined) {
      data.expectedDate = req.body.expectedDate ? new Date(req.body.expectedDate) : null;
    }

    if (req.body.status !== undefined) {
      const nextStatus = String(req.body.status).toUpperCase();
      if (!["PENDING", "APPROVED", "REJECTED"].includes(nextStatus)) {
        return res.status(400).json({ success: false, message: "Invalid task status." });
      }
      if (nextStatus === "APPROVED" || nextStatus === "REJECTED") {
        const isAuthorized = req.userRoleNames.some((r) => ["SUPER_ADMIN", "ADMIN", "MANAGER"].includes(r));
        if (!isAuthorized) {
          return res.status(403).json({ success: false, message: "Not authorized to approve or reject tasks." });
        }
        data.actionBy = req.user?.name || req.user?.email || "Admin";
        data.actionAt = new Date();
      }
      data.status = nextStatus;
    }

    const updated = await prisma.projectWorkflowTask.update({
      where: { id: existing.id },
      data,
    });

    // Sync project progress and log CRM CustomerActivity
    const [allTasks, parentProject] = await Promise.all([
      prisma.projectWorkflowTask.findMany({
        where: { projectId: req.params.id },
        select: { status: true },
      }),
      prisma.project.findUnique({
        where: { id: req.params.id },
        select: { id: true, customerId: true, status: true },
      }),
    ]);

    if (parentProject && allTasks.length > 0) {
      const approvedCount = allTasks.filter((t) => t.status === "APPROVED").length;
      const progressPercent = Math.round((approvedCount / allTasks.length) * 100);
      await prisma.project.update({
        where: { id: parentProject.id },
        data: {
          progressPercent,
          ...(approvedCount === allTasks.length ? { status: "COMPLETED" } : {}),
        },
      });

      if (parentProject.customerId && data.status) {
        await prisma.customerActivity.create({
          data: {
            customerId: parentProject.customerId,
            employeeId: req.user.employee?.id || null,
            activityType: "PROJECT_UPDATE",
            summary: `${existing.section === "PRODUCTION" ? "Production" : "Site"} — ${existing.taskName}: ${data.status}`,
          },
        });
      }
    }

    const io = req.app?.get?.("io");
    if (io) {
      io.emit("crm_updated", { projectId: req.params.id });
      io.emit("entity_changed", { entity: "crm", action: "project_workflow_updated", timestamp: Date.now() });
    }

    await logAudit({
      userId: req.user.id,
      action: `PROJECT_TASK_${data.status || "UPDATED"}`,
      entityType: "ProjectWorkflowTask",
      entityId: updated.id,
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.post(
  "/projects/:id/workflow/tasks/:taskId/attachment",
  workflowUpload.single("file"),
  async (req, res, next) => {
    try {
      const existing = await prisma.projectWorkflowTask.findFirst({
        where: { id: req.params.taskId, projectId: req.params.id },
      });
      if (!existing) return res.status(404).json({ success: false, message: "Task not found for this project." });
      if (!req.file) return res.status(400).json({ success: false, message: "Attachment file is required." });

      const attachmentUrl = persistUploadedFile(
        req.file,
        `/uploads/projects-workflow/${req.file.filename}`
      );
      const updated = await prisma.projectWorkflowTask.update({
        where: { id: existing.id },
        data: {
          attachmentUrl,
          attachmentName: req.file.originalname,
        },
      });

      await logAudit({
        userId: req.user.id,
        action: "UPLOAD_PROJECT_TASK_ATTACHMENT",
        entityType: "ProjectWorkflowTask",
        entityId: updated.id,
      });

      res.json({ success: true, data: updated });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/projects/:id/workflow/photos",
  workflowUpload.array("photos", 20),
  async (req, res, next) => {
    try {
      const project = await prisma.project.findFirst({
        where: { id: req.params.id, deletedAt: null },
      });
      if (!project) return res.status(404).json({ success: false, message: "Project not found." });
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ success: false, message: "At least one photo is required." });
      }

      const latRaw = req.body.latitude;
      const lngRaw = req.body.longitude;
      const latitude = latRaw !== undefined && latRaw !== "" && !isNaN(Number(latRaw)) ? new Prisma.Decimal(Number(latRaw).toFixed(7)) : null;
      const longitude = lngRaw !== undefined && lngRaw !== "" && !isNaN(Number(lngRaw)) ? new Prisma.Decimal(Number(lngRaw).toFixed(7)) : null;
      const capturedAt = req.body.capturedAt ? new Date(req.body.capturedAt) : new Date();
      const uploadedBy = req.user?.name || req.user?.email || "Admin";

      const created = await Promise.all(
        req.files.map((f) =>
          prisma.projectSitePhoto.create({
            data: {
              projectId: project.id,
              photoUrl: persistUploadedFile(f, `/uploads/projects-workflow/${f.filename}`),
              photoName: f.originalname,
              capturedAt: isNaN(capturedAt.getTime()) ? new Date() : capturedAt,
              latitude,
              longitude,
              locationLabel: req.body.locationLabel || project.location || null,
              remarks: req.body.remarks || null,
              uploadedBy,
            },
          })
        )
      );

      await logAudit({
        userId: req.user.id,
        action: "UPLOAD_SITE_PROGRESS_PHOTOS",
        entityType: "Project",
        entityId: project.id,
      });

      res.status(201).json({ success: true, data: created });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
