const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { z } = require("zod");
const prisma = require("../../config/prisma");
const { validateBody } = require("../../middleware/validateZod");
const { requireAuth } = require("../../middleware/rbac");
const { logAudit } = require("../../utils/auditLogger");

const router = express.Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

function getPrimaryRole(user) {
  return user.userRoles?.[0]?.role?.name || "EMPLOYEE";
}

function signTokens(user) {
  const payload = { id: user.id, role: getPrimaryRole(user) };
  const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
  const token = jwt.sign(payload, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || "7d",
  });
  const refreshToken = jwt.sign(payload, refreshSecret, { expiresIn: "30d" });
  return { token, refreshToken };
}

function formatUserResponse(user) {
  const roleNames = (user.userRoles || []).map((ur) => ur.role.name);
  const roleName = roleNames[0] || "EMPLOYEE";
  const permissions = {};
  (user.userRoles || []).forEach((ur) => {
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
  return {
    _id: user.id,
    id: user.id,
    name: user.name,
    email: user.email,
    role: roleName,
    roles: roleNames,
    status: user.status,
    isAdminPanelEnabled: roleName !== "EMPLOYEE",
    employeeId: user.employee?.employeeCode || null,
    employeeRecordId: user.employee?.id || null,
    permissions,
  };
}

router.post("/login", validateBody(loginSchema), async (req, res, next) => {
  try {
    const email = req.body.email.trim().toLowerCase();
    const user = await prisma.user.findFirst({
      where: { email, deletedAt: null },
      include: { userRoles: { include: { role: { include: { permissions: true } } } }, employee: true },
    });

    if (!user || !(await bcrypt.compare(req.body.password, user.passwordHash))) {
      return res.status(401).json({ success: false, message: "Invalid email or password" });
    }
    if (user.status !== "ACTIVE") {
      return res.status(403).json({ success: false, message: "Account is not active" });
    }

    const { token, refreshToken } = signTokens(user);
    await prisma.user.update({
      where: { id: user.id },
      data: { refreshTokenHash: await bcrypt.hash(refreshToken, 10), lastLoginAt: new Date() },
    });

    await logAudit({ userId: user.id, action: "LOGIN", entityType: "User", entityId: user.id, ipAddress: req.ip });
    res.json({ success: true, token, refreshToken, user: formatUserResponse(user) });
  } catch (err) {
    next(err);
  }
});

router.post("/refresh", async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (!refreshToken) return res.status(401).json({ success: false, message: "Refresh token required" });
    const refreshSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
    const decoded = jwt.verify(refreshToken, refreshSecret);
    const user = await prisma.user.findFirst({
      where: { id: decoded.id, deletedAt: null },
      include: { userRoles: { include: { role: { include: { permissions: true } } } }, employee: true },
    });
    if (!user || !user.refreshTokenHash || !(await bcrypt.compare(refreshToken, user.refreshTokenHash))) {
      return res.status(401).json({ success: false, message: "Invalid refresh token" });
    }
    const tokens = signTokens(user);
    await prisma.user.update({
      where: { id: user.id },
      data: { refreshTokenHash: await bcrypt.hash(tokens.refreshToken, 10) },
    });
    res.json({ success: true, ...tokens });
  } catch {
    res.status(401).json({ success: false, message: "Refresh token expired" });
  }
});

router.post("/logout", requireAuth, async (req, res, next) => {
  try {
    await prisma.user.update({ where: { id: req.user.id }, data: { refreshTokenHash: null } });
    res.json({ success: true, message: "Logged out" });
  } catch (err) {
    next(err);
  }
});

router.get("/me", requireAuth, (req, res) => {
  res.json({ success: true, user: formatUserResponse(req.user) });
});

router.post("/forgot-password", async (req, res, next) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ success: false, message: "Email is required" });
    const user = await prisma.user.findFirst({ where: { email, deletedAt: null } });
    if (user) {
      await logAudit({ userId: user.id, action: "FORGOT_PASSWORD_REQUEST", entityType: "User", entityId: user.id });
    }
    res.json({ success: true, message: "If the email exists, password reset instructions have been initiated." });
  } catch (err) {
    next(err);
  }
});

router.post("/reset-password", async (req, res, next) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const newPassword = String(req.body?.password || req.body?.newPassword || "");
    if (!email || newPassword.length < 6) {
      return res.status(400).json({ success: false, message: "Valid email and password (min 6 chars) required" });
    }
    const user = await prisma.user.findFirst({ where: { email, deletedAt: null } });
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash, refreshTokenHash: null } });
    await logAudit({ userId: user.id, action: "RESET_PASSWORD", entityType: "User", entityId: user.id });
    res.json({ success: true, message: "Password reset successfully" });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
