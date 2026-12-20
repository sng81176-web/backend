const express = require("express");
const bcrypt = require("bcryptjs");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { parsePagination, buildPageMeta } = require("../../utils/pagination");
const { logAudit } = require("../../utils/auditLogger");

const router = express.Router();
router.use(requireAuth, requireRoles("SUPER_ADMIN", "ADMIN"));

// List admin & system users with roles
router.get("/users", async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const where = { deletedAt: null };
    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          email: true,
          status: true,
          lastLoginAt: true,
          createdAt: true,
          userRoles: { include: { role: true } },
          employee: { select: { id: true, employeeCode: true, designation: true, department: true } },
        },
      }),
      prisma.user.count({ where }),
    ]);
    res.json({ success: true, data: users, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

// Create user with role assignment
router.post("/users", requireRoles("SUPER_ADMIN"), async (req, res, next) => {
  try {
    const passwordHash = await bcrypt.hash(req.body.password || "Admin@123", 12);
    const role = await prisma.role.findUnique({ where: { name: req.body.roleName || "ADMIN" } });
    if (!role) return res.status(400).json({ success: false, message: "Invalid role" });

    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { name: req.body.name, email: req.body.email.toLowerCase(), passwordHash },
      });
      await tx.userRole.create({ data: { userId: user.id, roleId: role.id } });
      return user;
    });

    await logAudit({ userId: req.user.id, action: "CREATE_USER", entityType: "User", entityId: created.id });
    res.status(201).json({ success: true, data: { id: created.id, name: created.name, email: created.email } });
  } catch (err) {
    next(err);
  }
});

// Activate / Deactivate user
router.patch("/users/:id/status", requireRoles("SUPER_ADMIN"), async (req, res, next) => {
  try {
    const updated = await prisma.user.update({
      where: { id: req.params.id },
      data: { status: req.body.status },
    });
    await logAudit({ userId: req.user.id, action: "UPDATE_USER_STATUS", entityType: "User", entityId: updated.id });
    res.json({ success: true, data: { id: updated.id, status: updated.status } });
  } catch (err) {
    next(err);
  }
});

// Roles & Permissions
router.get("/roles", async (_req, res, next) => {
  try {
    const roles = await prisma.role.findMany({ include: { permissions: true }, orderBy: { name: "asc" } });
    res.json({ success: true, data: roles });
  } catch (err) {
    next(err);
  }
});

router.put("/roles/:roleId/permissions", requireRoles("SUPER_ADMIN"), async (req, res, next) => {
  try {
    const { module, canView, canCreate, canEdit, canDelete, canExport } = req.body;
    const perm = await prisma.permission.upsert({
      where: { roleId_module: { roleId: req.params.roleId, module } },
      update: { canView, canCreate, canEdit, canDelete, canExport },
      create: { roleId: req.params.roleId, module, canView, canCreate, canEdit, canDelete, canExport },
    });
    await logAudit({ userId: req.user.id, action: "UPDATE_PERMISSION", entityType: "Permission", entityId: perm.id });
    res.json({ success: true, data: perm });
  } catch (err) {
    next(err);
  }
});

// Audit Logs
router.get("/audit-logs", async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: { user: { select: { id: true, name: true, email: true } } },
      }),
      prisma.auditLog.count(),
    ]);
    res.json({ success: true, data: logs, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
