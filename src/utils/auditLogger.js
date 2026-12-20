const prisma = require("../config/prisma");

async function logAudit({ userId, action, entityType, entityId, metadata = null, ipAddress = null }) {
  try {
    await prisma.auditLog.create({
      data: {
        userId: userId || null,
        action,
        entityType,
        entityId: entityId ? String(entityId) : null,
        metadata,
        ipAddress,
      },
    });
  } catch (err) {
    console.warn("AuditLog warning:", err.message);
  }
}

module.exports = { logAudit };
