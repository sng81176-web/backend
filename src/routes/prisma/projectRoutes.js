const express = require("express");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { parsePagination, buildPageMeta } = require("../../utils/pagination");

const router = express.Router();
router.use(requireAuth);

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

module.exports = router;
