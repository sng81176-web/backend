const jwt = require("jsonwebtoken");
const prisma = require("../config/prisma");

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await prisma.user.findFirst({
      where: { id: decoded.id, deletedAt: null },
      include: {
        userRoles: { include: { role: { include: { permissions: true } } } },
        employee: true,
      },
    });

    if (!user || user.status !== "ACTIVE") {
      return res.status(401).json({ success: false, message: "Account inactive or not found" });
    }

    req.user = user;
    req.userRoleNames = (user.userRoles || []).map((ur) => ur.role.name);
    next();
  } catch {
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }
}

function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    const roles = req.userRoleNames || [];
    if (roles.length === 0) {
      return res.status(403).json({ success: false, message: "Role not assigned" });
    }
    if (roles.includes("SUPER_ADMIN") || roles.some((r) => allowedRoles.includes(r))) {
      return next();
    }
    return res.status(403).json({ success: false, message: "Forbidden: insufficient role permissions" });
  };
}

module.exports = { requireAuth, requireRoles };
