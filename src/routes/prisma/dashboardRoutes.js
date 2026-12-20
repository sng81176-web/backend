const express = require("express");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");

const router = express.Router();
router.use(requireAuth);

router.get("/dashboard/stats", async (_req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [
      totalEmployees,
      totalClients,
      totalLeads,
      newLeads,
      pendingFollowups,
      totalQuotations,
      approvedQuotations,
      pendingQuotations,
      totalProjects,
      activeProjects,
      completedProjects,
      pendingTasks,
      completedTasks,
      todayAttendance,
      recentActivities,
    ] = await Promise.all([
      prisma.employee.count({ where: { deletedAt: null, status: "ACTIVE" } }),
      prisma.customer.count({ where: { deletedAt: null } }),
      prisma.lead.count({ where: { deletedAt: null } }),
      prisma.lead.count({ where: { deletedAt: null, createdAt: { gte: today } } }),
      prisma.lead.count({ where: { deletedAt: null, status: { in: ["NEW", "CONTACTED", "QUALIFIED"] } } }),
      prisma.quotation.count({ where: { deletedAt: null } }),
      prisma.quotation.count({ where: { deletedAt: null, status: "APPROVED" } }),
      prisma.quotation.count({ where: { deletedAt: null, status: "PENDING" } }),
      prisma.project.count({ where: { deletedAt: null } }),
      prisma.project.count({ where: { deletedAt: null, status: { in: ["PLANNING", "DESIGN", "EXECUTION"] } } }),
      prisma.project.count({ where: { deletedAt: null, status: "COMPLETED" } }),
      prisma.task.count({ where: { deletedAt: null, status: { in: ["PENDING", "IN_PROGRESS"] } } }),
      prisma.task.count({ where: { deletedAt: null, status: "COMPLETED" } }),
      prisma.attendance.findMany({ where: { date: today } }),
      prisma.auditLog.findMany({ take: 6, orderBy: { createdAt: "desc" }, include: { user: { select: { name: true } } } }),
    ]);

    const todayPresent = todayAttendance.filter((a) => a.status === "PRESENT").length;
    const todayLate = todayAttendance.filter((a) => a.status === "LATE").length;
    const todayHalfDay = todayAttendance.filter((a) => a.status === "HALF_DAY").length;
    const todayLeave = todayAttendance.filter((a) => a.status === "ON_LEAVE").length;
    const attendancePercentage = totalEmployees > 0 ? Math.round(((todayPresent + todayLate + todayHalfDay) / totalEmployees) * 100) : 0;

    res.json({
      success: true,
      data: {
        totalEmployees,
        totalClients,
        totalLeads,
        newLeads,
        pendingFollowups,
        totalQuotations,
        approvedQuotations,
        pendingQuotations,
        totalProjects,
        activeProjects,
        completedProjects,
        pendingTasks,
        completedTasks,
        todayPresent,
        todayLate,
        todayHalfDay,
        todayLeave,
        attendancePercentage,
        recentActivities: recentActivities.map((a) => ({
          id: a.id,
          title: `${a.action} (${a.entityType})`,
          date: a.createdAt,
          user: a.user?.name || "System",
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/reports/summary", requireRoles("ADMIN", "HR", "MANAGER", "ACCOUNTANT"), async (_req, res, next) => {
  try {
    const [leadStats, projectStats, incomeAgg, expenseAgg] = await Promise.all([
      prisma.lead.groupBy({ by: ["status"], _count: { id: true }, where: { deletedAt: null } }),
      prisma.project.groupBy({ by: ["status"], _count: { id: true }, where: { deletedAt: null } }),
      prisma.transaction.aggregate({ where: { type: "INCOME", deletedAt: null }, _sum: { amount: true } }),
      prisma.expense.aggregate({ where: { deletedAt: null }, _sum: { amount: true } }),
    ]);

    res.json({
      success: true,
      data: {
        leadStats,
        projectStats,
        totalIncome: Number(incomeAgg._sum.amount || 0),
        totalExpenses: Number(expenseAgg._sum.amount || 0),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/notifications", async (req, res, next) => {
  try {
    const list = await prisma.notification.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    res.json({ success: true, data: list, notifications: list });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
