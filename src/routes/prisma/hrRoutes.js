const express = require("express");
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { validateBody } = require("../../middleware/validateZod");
const { parsePagination, buildPageMeta } = require("../../utils/pagination");
const { logAudit } = require("../../utils/auditLogger");

const router = express.Router();
router.use(requireAuth);

const createEmpSchema = z.object({
  fullName: z.string().min(2).optional(),
  name: z.string().min(2).optional(),
  email: z.string().email().optional().or(z.literal("")),
  password: z.string().min(6).optional().or(z.literal("")),
  phone: z.string().optional(),
  departmentId: z.string().uuid().optional().nullable(),
  department: z.string().optional().nullable(),
  managerId: z.string().uuid().optional().nullable(),
  designation: z.string().optional(),
  joiningDate: z.string().optional(),
  salary: z.coerce.number().min(0).optional(),
  workingHours: z.coerce.number().min(0).optional(),
  roleName: z.string().optional(),
  role: z.string().optional(),
  status: z.string().optional(),
  isAdminPanelEnabled: z.boolean().optional(),
  permissions: z.record(z.any()).optional(),
});

// ── Employees ────────────────────────────────────────────────────────────────
router.get("/employees", async (req, res, next) => {
  try {
    const roles = req.userRoleNames || [];
    const hasRoleAccess = roles.some((r) => ["SUPER_ADMIN", "ADMIN", "HR", "MANAGER"].includes(r));
    const hasEmployeesViewPerm = (req.user?.userRoles || []).some((ur) =>
      (ur.role?.permissions || []).some((p) => p.module === "employees" && p.canView === true)
    );
    if (!hasRoleAccess && !hasEmployeesViewPerm) {
      return res.status(403).json({ success: false, message: "Forbidden: insufficient role permissions" });
    }
    const { page, limit, skip, take } = parsePagination(req.query);
    const search = (req.query.search || "").trim();
    const isRestrictedSalary = !req.userRoleNames.some((r) => ["SUPER_ADMIN", "ADMIN", "HR", "ACCOUNTANT"].includes(r));

    const where = {
      deletedAt: null,
      ...(req.query.status ? { status: req.query.status } : {}),
      ...(req.query.departmentId ? { departmentId: req.query.departmentId } : {}),
      ...(search
        ? {
            OR: [
              { fullName: { contains: search, mode: "insensitive" } },
              { employeeCode: { contains: search, mode: "insensitive" } },
              { designation: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: {
          department: true,
          manager: { select: { id: true, fullName: true, employeeCode: true } },
          user: {
            select: {
              email: true,
              status: true,
              userRoles: { include: { role: { include: { permissions: true } } } },
            },
          },
        },
      }),
      prisma.employee.count({ where }),
    ]);

    const safeItems = items.map((e) => {
      const roleName = e.user?.userRoles?.[0]?.role?.name || "EMPLOYEE";
      const permissions = {};
      (e.user?.userRoles || []).forEach((ur) => {
        (ur.role?.permissions || []).forEach((p) => {
          permissions[p.module] = {
            view: p.canView,
            create: p.canCreate,
            edit: p.canEdit,
            delete: p.canDelete,
            export: p.canExport,
          };
        });
      });
      const userStatus = e.user?.status || e.status || "ACTIVE";
      return {
        ...e,
        _id: e.id,
        name: e.fullName,
        email: e.user?.email || "",
        role: roleName,
        status: userStatus,
        isAdminPanelEnabled: userStatus === "ACTIVE" && roleName !== "EMPLOYEE",
        permissions,
        employeeId: e.employeeCode,
        department: e.department?.name || "",
        salary: isRestrictedSalary ? undefined : e.salary,
      };
    });
    res.json({ success: true, data: safeItems, employees: safeItems, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.get("/employees/deleted", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    const items = await prisma.employee.findMany({
      where: { deletedAt: { not: null } },
      orderBy: { deletedAt: "desc" },
      include: {
        department: true,
        user: { select: { email: true, status: true } },
      },
    });
    const safeItems = items.map((e) => ({
      ...e,
      _id: e.id,
      name: e.fullName,
      email: e.user?.email || "",
      employeeId: e.employeeCode,
      department: e.department?.name || "",
    }));
    res.json({ success: true, data: safeItems, employees: safeItems });
  } catch (err) {
    next(err);
  }
});

router.post("/employees", requireRoles("ADMIN", "HR", "MANAGER"), validateBody(createEmpSchema), async (req, res, next) => {
  try {
    const fullName = (req.body.fullName || req.body.name || "").trim();
    if (!fullName) return res.status(400).json({ success: false, message: "Name is required" });

    const emailNorm = (req.body.email || "").trim().toLowerCase();
    if (emailNorm) {
      const existingUser = await prisma.user.findUnique({ where: { email: emailNorm } });
      if (existingUser) {
        return res.status(409).json({ success: false, message: `An account with email "${emailNorm}" already exists.` });
      }
    }

    const count = await prisma.employee.count();
    const employeeCode = `EMP${String(count + 1).padStart(3, "0")}`;
    const targetStatus = String(req.body.status || "ACTIVE").toUpperCase() === "INACTIVE" ? "INACTIVE" : "ACTIVE";
    const rawPassword =
      (req.body.password || "").trim() ||
      `Aru#${Math.random().toString(36).slice(-6)}!`;

    const created = await prisma.$transaction(async (tx) => {
      let userId = null;
      let assignedRoleName = "EMPLOYEE";
      if (emailNorm) {
        const targetRole = String(req.body.roleName || req.body.role || "EMPLOYEE").trim().toUpperCase();
        assignedRoleName = targetRole;
        const role = await tx.role.upsert({
          where: { name: targetRole },
          update: {},
          create: { name: targetRole },
        });
        if (req.body.permissions && typeof req.body.permissions === "object") {
          const permEntries = Object.entries(req.body.permissions).filter(
            ([, perms]) => perms && typeof perms === "object"
          );
          await Promise.all(
            permEntries.map(([mod, perms]) =>
              tx.permission.upsert({
                where: { roleId_module: { roleId: role.id, module: mod } },
                update: {
                  canView: perms.view !== false,
                  canCreate: Boolean(perms.create),
                  canEdit: Boolean(perms.edit),
                  canDelete: Boolean(perms.delete),
                  canExport: Boolean(perms.export),
                },
                create: {
                  roleId: role.id,
                  module: mod,
                  canView: perms.view !== false,
                  canCreate: Boolean(perms.create),
                  canEdit: Boolean(perms.edit),
                  canDelete: Boolean(perms.delete),
                  canExport: Boolean(perms.export),
                },
              })
            )
          );
        }
        const passwordHash = await bcrypt.hash(rawPassword, 12);
        const user = await tx.user.create({
          data: { name: fullName, email: emailNorm, passwordHash, status: targetStatus },
        });
        await tx.userRole.create({ data: { userId: user.id, roleId: role.id } });
        userId = user.id;
      }

      let departmentId = req.body.departmentId || null;
      const deptName = (req.body.department || "").trim();
      if (!departmentId && deptName) {
        const dept = await tx.department.upsert({
          where: { name: deptName },
          update: {},
          create: { name: deptName },
        });
        departmentId = dept.id;
      }
      
      const emp = await tx.employee.create({
        data: {
          userId,
          employeeCode,
          fullName,
          phone: req.body.phone || null,
          departmentId,
          managerId: req.body.managerId || null,
          designation: req.body.designation || null,
          joiningDate: req.body.joiningDate ? new Date(req.body.joiningDate) : undefined,
          salary: req.body.salary || 0,
          status: targetStatus,
        },
        include: { department: true },
      });
      return { emp, assignedRoleName };
    });

    await logAudit({ userId: req.user.id, action: "CREATE_EMPLOYEE", entityType: "Employee", entityId: created.emp.id });
    res.status(201).json({
      success: true,
      data: created.emp,
      credentials: emailNorm
        ? { email: emailNorm, password: rawPassword, role: created.assignedRoleName }
        : null,
    });
  } catch (err) {
    next(err);
  }
});

async function withPgRetry(fn, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const msg = String(err?.message || "");
      const isReset =
        err?.code === "P1017" ||
        err?.code === "P1001" ||
        msg.includes("10054") ||
        msg.includes("ECONNRESET") ||
        msg.includes("ConnectionReset");
      if (isReset && attempt < retries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

router.put("/employees/:id", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    const nextName = (req.body.fullName || req.body.name || "").trim() || undefined;
    const nextEmail = req.body.email ? String(req.body.email).trim().toLowerCase() : undefined;
    const nextStatus =
      req.body.status !== undefined
        ? String(req.body.status).toUpperCase() === "INACTIVE"
          ? "INACTIVE"
          : "ACTIVE"
        : req.body.isAdminPanelEnabled === false
          ? "INACTIVE"
          : undefined;

    const { emp, role } = await withPgRetry(() =>
      prisma.$transaction(async (tx) => {
        const empRecord = await tx.employee.update({
          where: { id: req.params.id },
          data: {
            ...(nextName ? { fullName: nextName } : {}),
            ...(req.body.phone !== undefined ? { phone: req.body.phone } : {}),
            ...(req.body.departmentId !== undefined ? { departmentId: req.body.departmentId } : {}),
            ...(req.body.managerId !== undefined ? { managerId: req.body.managerId } : {}),
            ...(req.body.designation !== undefined ? { designation: req.body.designation } : {}),
            ...(req.body.salary !== undefined ? { salary: req.body.salary } : {}),
            ...(nextStatus ? { status: nextStatus } : {}),
          },
        });

        if (empRecord.userId && (nextName || nextEmail || nextStatus)) {
          await tx.user.update({
            where: { id: empRecord.userId },
            data: {
              ...(nextName ? { name: nextName } : {}),
              ...(nextEmail ? { email: nextEmail } : {}),
              ...(nextStatus ? { status: nextStatus, ...(nextStatus === "INACTIVE" ? { refreshTokenHash: null } : {}) } : {}),
            },
          });
        }

        let roleRecord = null;
        const requestedRole = (req.body.roleName || req.body.role || "").trim().toUpperCase();
        if (requestedRole && empRecord.userId) {
          roleRecord = await tx.role.upsert({
            where: { name: requestedRole },
            update: {},
            create: { name: requestedRole },
          });
          await tx.userRole.deleteMany({ where: { userId: empRecord.userId } });
          await tx.userRole.create({ data: { userId: empRecord.userId, roleId: roleRecord.id } });
        }

        return { emp: empRecord, role: roleRecord };
      }, { maxWait: 10000, timeout: 20000 })
    );

    if (role && req.body.permissions && typeof req.body.permissions === "object") {
      const permEntries = Object.entries(req.body.permissions).filter(
        ([, perms]) => perms && typeof perms === "object"
      );
      if (permEntries.length > 0) {
        await withPgRetry(() =>
          prisma.$transaction(
            permEntries.map(([mod, perms]) =>
              prisma.permission.upsert({
                where: { roleId_module: { roleId: role.id, module: mod } },
                update: {
                  canView: Boolean(perms.view),
                  canCreate: Boolean(perms.create),
                  canEdit: Boolean(perms.edit),
                  canDelete: Boolean(perms.delete),
                  canExport: Boolean(perms.export),
                },
                create: {
                  roleId: role.id,
                  module: mod,
                  canView: Boolean(perms.view),
                  canCreate: Boolean(perms.create),
                  canEdit: Boolean(perms.edit),
                  canDelete: Boolean(perms.delete),
                  canExport: Boolean(perms.export),
                },
              })
            )
          )
        );
      }
    }

    const updated = emp;
    await logAudit({ userId: req.user.id, action: "UPDATE_EMPLOYEE", entityType: "Employee", entityId: updated.id });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.patch("/employees/:id/reset-password", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    const newPassword = String(req.body.newPassword || req.body.password || "").trim();
    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, message: "Password must be at least 6 characters." });
    }
    const emp = await prisma.employee.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!emp || !emp.userId) {
      return res.status(404).json({ success: false, message: "User account not found for this employee." });
    }
    const passwordHash = await bcrypt.hash(newPassword, 12);
    await prisma.user.update({
      where: { id: emp.userId },
      data: { passwordHash, refreshTokenHash: null },
    });
    await logAudit({ userId: req.user.id, action: "RESET_USER_PASSWORD", entityType: "User", entityId: emp.userId });
    res.json({ success: true, message: "Password reset successfully." });
  } catch (err) {
    next(err);
  }
});

router.patch("/employees/:id/panel-access", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    const enabled = Boolean(req.body.isAdminPanelEnabled);
    const nextStatus = enabled ? "ACTIVE" : "INACTIVE";
    const emp = await prisma.employee.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!emp) return res.status(404).json({ success: false, message: "User not found." });

    await prisma.$transaction(async (tx) => {
      await tx.employee.update({ where: { id: emp.id }, data: { status: nextStatus } });
      if (emp.userId) {
        await tx.user.update({
          where: { id: emp.userId },
          data: { status: nextStatus, ...(!enabled ? { refreshTokenHash: null } : {}) },
        });
      }
    });

    await logAudit({
      userId: req.user.id,
      action: enabled ? "ACTIVATE_USER" : "DEACTIVATE_USER",
      entityType: "Employee",
      entityId: emp.id,
    });
    res.json({ success: true, status: nextStatus, isAdminPanelEnabled: enabled });
  } catch (err) {
    next(err);
  }
});

router.delete("/employees/:id", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    await prisma.employee.update({
      where: { id: req.params.id },
      data: { deletedAt: new Date(), status: "INACTIVE" },
    });
    await logAudit({ userId: req.user.id, action: "DELETE_EMPLOYEE", entityType: "Employee", entityId: req.params.id });
    res.json({ success: true, message: "Employee deactivated" });
  } catch (err) {
    next(err);
  }
});

router.post("/employees/:id/restore", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    const emp = await prisma.employee.findUnique({ where: { id: req.params.id } });
    if (!emp) return res.status(404).json({ success: false, message: "Employee not found." });

    const restored = await prisma.$transaction(async (tx) => {
      const updatedEmp = await tx.employee.update({
        where: { id: emp.id },
        data: { deletedAt: null, status: "ACTIVE" },
      });
      if (emp.userId) {
        await tx.user.update({
          where: { id: emp.userId },
          data: { deletedAt: null, status: "ACTIVE" },
        });
      }
      return updatedEmp;
    });

    await logAudit({ userId: req.user.id, action: "RESTORE_EMPLOYEE", entityType: "Employee", entityId: emp.id });
    res.json({ success: true, message: "Employee restored successfully.", data: restored });
  } catch (err) {
    next(err);
  }
});

router.post("/employees/:id/salary-setup", requireRoles("ADMIN", "HR", "ACCOUNTANT"), async (req, res, next) => {
  try {
    const basic = Number(req.body.basicSalary ?? 0);
    const allowances = Number(req.body.allowances ?? 0);
    const hra = Number(req.body.hra ?? 0);
    if (!Number.isFinite(basic) || basic < 0 || !Number.isFinite(allowances) || allowances < 0 || !Number.isFinite(hra) || hra < 0) {
      return res.status(400).json({ success: false, message: "Salary components must be valid non-negative numbers." });
    }

    const emp = await prisma.employee.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!emp) return res.status(404).json({ success: false, message: "Employee not found." });

    const totalSalary = basic + allowances + hra;
    const effectiveDate = req.body.effectiveFrom || new Date().toISOString().split("T")[0];

    const updated = await prisma.employee.update({
      where: { id: emp.id },
      data: { salary: totalSalary },
    });

    await logAudit({
      userId: req.user.id,
      action: "SALARY_SETUP",
      entityType: "Employee",
      entityId: emp.id,
      metadata: { basicSalary: basic, allowances, hra, effectiveFrom: effectiveDate, totalSalary },
    });

    res.json({
      success: true,
      message: "Salary configured successfully.",
      data: {
        ...updated,
        salaryStructure: { basic, allowances, hra, effectiveDate },
      },
    });
  } catch (err) {
    next(err);
  }
});

// ── Departments ──────────────────────────────────────────────────────────────
router.get("/departments", async (_req, res, next) => {
  try {
    const list = await prisma.department.findMany({ where: { deletedAt: null }, orderBy: { name: "asc" } });
    res.json({ success: true, data: list });
  } catch (err) {
    next(err);
  }
});

router.post("/departments", requireRoles("ADMIN", "HR"), async (req, res, next) => {
  try {
    const dept = await prisma.department.create({ data: { name: req.body.name, description: req.body.description } });
    res.status(201).json({ success: true, data: dept });
  } catch (err) {
    next(err);
  }
});

// ── Attendance & Corrections ─────────────────────────────────────────────────
router.post("/attendance/check-in", async (req, res, next) => {
  try {
    const empId = req.body.employeeId || req.user.employee?.id;
    if (!empId) return res.status(400).json({ success: false, message: "Employee profile required" });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const record = await prisma.attendance.upsert({
      where: { employeeId_date: { employeeId: empId, date: today } },
      update: {},
      create: { employeeId: empId, date: today, checkInTime: new Date(), status: "PRESENT" },
    });
    res.json({ success: true, data: record });
  } catch (err) {
    next(err);
  }
});

router.post("/attendance/check-out", async (req, res, next) => {
  try {
    const empId = req.body.employeeId || req.user.employee?.id;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const existing = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: empId, date: today } } });
    if (!existing || !existing.checkInTime) {
      return res.status(400).json({ success: false, message: "No check-in found for today" });
    }
    const now = new Date();
    const hours = Number(((now - existing.checkInTime) / 3600000).toFixed(2));
    const updated = await prisma.attendance.update({
      where: { id: existing.id },
      data: { checkOutTime: now, workingHours: hours, status: hours < 4 ? "HALF_DAY" : existing.status },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.post("/attendance/manual", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const targetId = req.body.employeeId || req.body.userId;
    if (!targetId) {
      return res.status(400).json({ success: false, message: "Employee is required." });
    }
    const emp = await prisma.employee.findFirst({
      where: {
        deletedAt: null,
        OR: [{ id: targetId }, { userId: targetId }],
      },
    });
    if (!emp) {
      return res.status(404).json({ success: false, message: "Employee record not found." });
    }

    const dateStr = (req.body.date || new Date().toISOString().split("T")[0]).slice(0, 10);
    const targetDate = new Date(dateStr);
    if (isNaN(targetDate.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid attendance date." });
    }

    const rawStatus = String(req.body.status || "PRESENT").toUpperCase();
    const statusMap = {
      PRESENT: "PRESENT",
      LATE: "LATE",
      HALF_DAY: "HALF_DAY",
      ABSENT: "ABSENT",
      PAID_LEAVE: "ON_LEAVE",
      UNPAID_LEAVE: "ON_LEAVE",
      LEAVE: "ON_LEAVE",
      ON_LEAVE: "ON_LEAVE",
    };
    const mappedStatus = statusMap[rawStatus] || "PRESENT";

    const parseTimeOnDate = (t) => {
      if (!t || typeof t !== "string") return null;
      const m = t.trim().match(/^(\d{1,2}):(\d{2})/);
      if (!m) return null;
      const d = new Date(`${dateStr}T${m[1].padStart(2, "0")}:${m[2]}:00`);
      return isNaN(d.getTime()) ? null : d;
    };

    const checkIn = parseTimeOnDate(req.body.checkInTime);
    const checkOut = parseTimeOnDate(req.body.checkOutTime);
    let workingHours = 0;
    if (checkIn && checkOut && checkOut > checkIn) {
      workingHours = Number(((checkOut - checkIn) / 3600000).toFixed(2));
    } else if (mappedStatus === "PRESENT") {
      workingHours = 9;
    } else if (mappedStatus === "HALF_DAY") {
      workingHours = 4;
    }

    const actorName = req.user?.name || req.user?.email || "Admin";
    const noteParts = [
      req.body.remarks ? req.body.remarks.trim() : "",
      `Marked manually by ${actorName}${rawStatus.includes("LEAVE") ? ` (${rawStatus})` : ""}`,
    ].filter(Boolean);

    const record = await prisma.attendance.upsert({
      where: { employeeId_date: { employeeId: emp.id, date: targetDate } },
      update: {
        status: mappedStatus,
        checkInTime: checkIn,
        checkOutTime: checkOut,
        workingHours,
        notes: noteParts.join(" | "),
      },
      create: {
        employeeId: emp.id,
        date: targetDate,
        status: mappedStatus,
        checkInTime: checkIn,
        checkOutTime: checkOut,
        workingHours,
        notes: noteParts.join(" | "),
      },
      include: { employee: { select: { id: true, fullName: true, employeeCode: true } } },
    });

    await logAudit({
      userId: req.user.id,
      action: "MARK_MANUAL_ATTENDANCE",
      entityType: "Attendance",
      entityId: record.id,
    });
    res.json({ success: true, data: record, message: "Manual attendance saved." });
  } catch (err) {
    next(err);
  }
});

router.get("/attendance/admin/daily-list", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const dateStr = req.query.date || new Date().toISOString().split("T")[0];
    const targetDate = new Date(dateStr);
    const list = await prisma.attendance.findMany({
      where: { date: targetDate },
      include: { employee: { select: { fullName: true, employeeCode: true, designation: true } } },
    });
    res.json({ success: true, list });
  } catch (err) {
    next(err);
  }
});

router.get("/attendance/corrections", async (req, res, next) => {
  try {
    const isManagerial = req.userRoleNames.some((r) => ["SUPER_ADMIN", "ADMIN", "HR", "MANAGER"].includes(r));
    const where = isManagerial ? {} : { employeeId: req.user.employee?.id };
    const list = await prisma.attendanceCorrection.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { employee: { select: { fullName: true, employeeCode: true } }, attendance: true },
    });
    res.json({ success: true, data: list });
  } catch (err) {
    next(err);
  }
});

router.post("/attendance/corrections", async (req, res, next) => {
  try {
    const correction = await prisma.attendanceCorrection.create({
      data: {
        attendanceId: req.body.attendanceId,
        employeeId: req.user.employee?.id,
        requestedIn: req.body.requestedIn ? new Date(req.body.requestedIn) : null,
        requestedOut: req.body.requestedOut ? new Date(req.body.requestedOut) : null,
        reason: req.body.reason,
      },
    });
    res.status(201).json({ success: true, data: correction });
  } catch (err) {
    next(err);
  }
});

router.patch("/attendance/corrections/:id", requireRoles("ADMIN", "HR", "MANAGER"), async (req, res, next) => {
  try {
    const updated = await prisma.attendanceCorrection.update({
      where: { id: req.params.id },
      data: {
        status: req.body.status,
        reviewedById: req.user.employee?.id || null,
        reviewComment: req.body.reviewComment || null,
      },
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
