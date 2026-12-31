const express = require("express");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");

const router = express.Router();
router.use(requireAuth);

const STATS_CACHE_TTL_MS = 20 * 1000;
const statsCache = new Map();

function invalidateDashboardCache() {
  statsCache.clear();
}

router.get("/dashboard/stats", async (req, res, next) => {
  try {
    const range = String(req.query.range || "30d");
    const isSuper = (req.userRoleNames || []).map((r) => String(r).toUpperCase()).includes("SUPER_ADMIN");
    const leadVisibilityWhere = isSuper
      ? { deletedAt: null }
      : { deletedAt: null, assignedToId: req.user.employee?.id || "00000000-0000-0000-0000-000000000000" };

    const cacheKey = `${req.user.id}:${range}`;
    const cached = statsCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < STATS_CACHE_TTL_MS) {
      return res.json({ success: true, data: cached.data, cached: true });
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [
      totalEmployees,
      totalClients,
      newLeads,
      leadGroups,
      quotationGroups,
      projectGroups,
      taskGroups,
      attendanceGroups,
      recentActivities,
    ] = await Promise.all([
      prisma.employee.count({ where: { deletedAt: null, status: "ACTIVE" } }),
      prisma.customer.count({ where: { deletedAt: null } }),
      prisma.lead.count({ where: { ...leadVisibilityWhere, createdAt: { gte: today } } }),
      prisma.lead.groupBy({ by: ["status"], _count: { id: true }, where: leadVisibilityWhere }),
      prisma.quotation.groupBy({ by: ["status"], _count: { id: true }, where: { deletedAt: null } }),
      prisma.project.groupBy({ by: ["status"], _count: { id: true }, where: { deletedAt: null } }),
      prisma.task.groupBy({ by: ["status"], _count: { id: true }, where: { deletedAt: null } }),
      prisma.attendance.groupBy({ by: ["status"], _count: { id: true }, where: { date: today } }),
      prisma.auditLog.findMany({ take: 6, orderBy: { createdAt: "desc" }, include: { user: { select: { name: true } } } }),
    ]);

    const sumMap = (groups) =>
      groups.reduce((acc, g) => {
        acc[g.status] = g._count.id;
        return acc;
      }, {});

    const leadMap = sumMap(leadGroups);
    const totalLeads = Object.values(leadMap).reduce((a, b) => a + b, 0);
    const pendingFollowups = (leadMap.NEW || 0) + (leadMap.CONTACTED || 0) + (leadMap.QUALIFIED || 0);

    const quoteMap = sumMap(quotationGroups);
    const totalQuotations = Object.values(quoteMap).reduce((a, b) => a + b, 0);
    const approvedQuotations = quoteMap.APPROVED || 0;
    const pendingQuotations = quoteMap.PENDING || 0;

    const projMap = sumMap(projectGroups);
    const totalProjects = Object.values(projMap).reduce((a, b) => a + b, 0);
    const activeProjects = (projMap.PLANNING || 0) + (projMap.DESIGN || 0) + (projMap.EXECUTION || 0);
    const completedProjects = projMap.COMPLETED || 0;

    const taskMap = sumMap(taskGroups);
    const pendingTasks = (taskMap.PENDING || 0) + (taskMap.IN_PROGRESS || 0);
    const completedTasks = taskMap.COMPLETED || 0;

    const attMap = sumMap(attendanceGroups);
    const todayPresent = attMap.PRESENT || 0;
    const todayLate = attMap.LATE || 0;
    const todayHalfDay = attMap.HALF_DAY || 0;
    const todayLeave = attMap.ON_LEAVE || 0;
    const attendancePercentage =
      totalEmployees > 0 ? Math.round(((todayPresent + todayLate + todayHalfDay) / totalEmployees) * 100) : 0;

    const payload = {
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
    };

    statsCache.set(cacheKey, { ts: Date.now(), data: payload });
    res.json({ success: true, data: payload });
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

router.get("/reports/details", requireRoles("ADMIN", "HR", "MANAGER", "ACCOUNTANT"), async (req, res, next) => {
  try {
    const type = String(req.query.type || "sales_funnel").toLowerCase();
    const range = String(req.query.range || "month").toLowerCase();
    const now = new Date();
    const startDate = req.query.startDate ? new Date(req.query.startDate) : new Date(now);
    if (!req.query.startDate) {
      if (range === "quarter") startDate.setMonth(now.getMonth() - 3);
      else if (range === "year") startDate.setFullYear(now.getFullYear() - 1);
      else startDate.setMonth(now.getMonth() - 1);
    }

    if (type === "sales_funnel" || type === "crm") {
      const leads = await prisma.lead.findMany({
        where: { deletedAt: null, createdAt: { gte: startDate } },
        orderBy: { createdAt: "desc" },
        include: { quotations: { where: { deletedAt: null } } },
      });
      const records = leads.map((l) => ({
        "Lead ID": l.leadNumber || l.id,
        Name: l.fullName,
        Phone: l.phone,
        Property: l.propertyName || "—",
        Stage: l.status,
        "Estimated Value": `₹${Number(l.estimatedBudget || 0).toLocaleString("en-IN")}`,
        "Final Value": l.finalValue ? `₹${Number(l.finalValue).toLocaleString("en-IN")}` : "—",
      }));
      return res.json({ success: true, data: records, reports: records });
    }

    if (type === "quotation") {
      const quotes = await prisma.quotation.findMany({
        where: { deletedAt: null, createdAt: { gte: startDate } },
        orderBy: { createdAt: "desc" },
        include: { customer: true },
      });
      const records = quotes.map((q) => ({
        "Quote No": q.quoteNumber,
        Title: q.title,
        Customer: q.customer?.fullName || "—",
        Status: q.status,
        "Grand Total": `₹${Number(q.grandTotal || 0).toLocaleString("en-IN")}`,
        Date: q.createdAt.toISOString().split("T")[0],
      }));
      return res.json({ success: true, data: records, reports: records });
    }

    if (type === "offer_letter") {
      const offers = await prisma.offerLetter.findMany({
        where: { deletedAt: null, createdAt: { gte: startDate } },
        orderBy: { createdAt: "desc" },
      });
      const records = offers.map((o) => ({
        "Offer No": o.offerLetterNumber,
        Candidate: o.candidateName,
        Designation: o.designation,
        Salary: `₹${Number(o.monthlySalary || 0).toLocaleString("en-IN")}`,
        Status: o.status,
      }));
      return res.json({ success: true, data: records, reports: records });
    }

    const att = await prisma.attendance.findMany({
      where: { date: { gte: startDate } },
      orderBy: { date: "desc" },
      take: 100,
      include: { employee: { select: { fullName: true, employeeCode: true } } },
    });
    const records = att.map((a) => ({
      "Emp ID": a.employee?.employeeCode || "—",
      Employee: a.employee?.fullName || "—",
      Date: a.date.toISOString().split("T")[0],
      Status: a.status,
      Hours: Number(a.workingHours || 0),
    }));
    res.json({ success: true, data: records, reports: records });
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

router.invalidateDashboardCache = invalidateDashboardCache;
module.exports = router;
