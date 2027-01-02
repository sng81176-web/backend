const express = require("express");
const prisma = require("../../config/prisma");
const { requireAuth, requireRoles } = require("../../middleware/rbac");
const { parsePagination, buildPageMeta } = require("../../utils/pagination");

const router = express.Router();
router.use(requireAuth, requireRoles("ADMIN", "ACCOUNTANT", "MANAGER", "SALES_EXECUTIVE"));

function serializeQuotation(q) {
  if (!q) return null;
  const items = Array.isArray(q.items)
    ? q.items.map((it, idx) => ({
        ...it,
        _id: it.id,
        itemNumber: idx + 1,
        name: it.itemName,
        rate: Number(it.unitPrice || 0),
        quantity: Number(it.quantity || 1),
        amount: Number(it.lineTotal || 0),
        gstPercent: Number(it.gstPercent || 18),
      }))
    : [];
  const subtotal = Number(q.subtotal || 0);
  const discountAmount = Number(q.discountAmount || 0);
  const taxAmount = Number(q.taxAmount || 0);
  const grandTotal = Number(q.grandTotal || 0);
  const clientName = q.customer?.fullName || q.lead?.name || "";
  const clientPhone = q.customer?.phone || q.lead?.phone || "";
  const clientEmail = q.customer?.email || q.lead?.email || "";
  const clientAddress = q.customer?.address || q.lead?.location || "";
  const client =
    clientName || clientPhone || clientEmail || clientAddress
      ? {
          name: clientName,
          phone: clientPhone && clientPhone !== "—" ? clientPhone : "",
          email: clientEmail,
          address: clientAddress,
        }
      : undefined;
  const createdHistory = Array.isArray(q.history)
    ? q.history.find((h) => String(h.action || "").toUpperCase() === "CREATED") || q.history[0]
    : null;
  const designerName = createdHistory?.changedBy || q.lead?.assignedTo?.fullName || "";
  return {
    ...q,
    _id: q.id,
    quotationNumber: q.quoteNumber,
    projectTitle: q.title,
    client,
    customerName: clientName,
    customerPhone: client?.phone || "",
    designerName,
    createdBy: designerName ? { name: designerName } : undefined,
    subtotal,
    discountAmount,
    taxAmount,
    grandTotal,
    pricing: {
      subtotal,
      discountAmount,
      gstAmount: taxAmount,
      grandTotal,
    },
    items,
  };
}

// ── Quotation Config & Summary (must precede /quotations/:id) ─────────────────
const quotationConfigStore = {
  standaloneAccessoryOptions: [],
  standaloneHardwareOptions: [],
};

router.get("/quotations/config", (_req, res) => {
  res.json({ success: true, data: quotationConfigStore });
});

router.post("/quotations/config/options", (req, res) => {
  const { type, option, value } = req.body || {};
  const val = String(option || value || "").trim();
  if (!val) {
    return res.status(400).json({ success: false, message: "Option value is required." });
  }
  if (type === "standaloneHardware") {
    if (!quotationConfigStore.standaloneHardwareOptions.includes(val)) {
      quotationConfigStore.standaloneHardwareOptions.push(val);
    }
  } else if (type === "standaloneAccessory") {
    if (!quotationConfigStore.standaloneAccessoryOptions.includes(val)) {
      quotationConfigStore.standaloneAccessoryOptions.push(val);
    }
  }
  const io = req.app?.get?.("io");
  if (io) io.emit("quotation_config_updated", quotationConfigStore);
  res.json({ success: true, data: quotationConfigStore });
});

router.get("/quotations/summary", async (_req, res, next) => {
  try {
    const grouped = await prisma.quotation.groupBy({
      by: ["status"],
      where: { deletedAt: null },
      _count: { id: true },
      _sum: { grandTotal: true },
    });

    let totalQuotations = 0;
    let totalPipelineValue = 0;
    let approvedCount = 0;
    let approvedValue = 0;
    let convertedCount = 0;
    let sentCount = 0;
    let draftCount = 0;

    for (const row of grouped) {
      const cnt = row._count?.id || 0;
      const val = Number(row._sum?.grandTotal || 0);
      const st = String(row.status || "DRAFT").toUpperCase();
      totalQuotations += cnt;
      totalPipelineValue += val;
      if (st === "APPROVED") {
        approvedCount += cnt;
        approvedValue += val;
      } else if (st === "CONVERTED") {
        convertedCount += cnt;
        approvedValue += val;
      } else if (st === "SENT" || st === "PENDING") {
        sentCount += cnt;
      } else if (st === "DRAFT") {
        draftCount += cnt;
      }
    }

    res.json({
      success: true,
      summary: {
        totalQuotations,
        totalPipelineValue,
        approvedCount,
        approvedValue,
        convertedCount,
        sentCount,
        draftCount,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ── Quotations (with Items & History) ────────────────────────────────────────
router.get("/quotations", async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const where = { deletedAt: null, ...(req.query.status ? { status: req.query.status } : {}) };
    const [items, total] = await Promise.all([
      prisma.quotation.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: "desc" },
        include: {
          items: true,
          history: { orderBy: { createdAt: "desc" }, take: 5 },
          customer: true,
          lead: { include: { assignedTo: { select: { fullName: true } } } },
        },
      }),
      prisma.quotation.count({ where }),
    ]);
    const serialized = items.map(serializeQuotation);
    res.json({ success: true, data: serialized, quotations: serialized, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.get("/quotations/:id", async (req, res, next) => {
  try {
    const q = await prisma.quotation.findFirst({
      where: { id: req.params.id, deletedAt: null },
      include: { items: true, history: { orderBy: { createdAt: "desc" } }, customer: true, lead: true },
    });
    if (!q) return res.status(404).json({ success: false, message: "Quotation not found" });
    const serialized = serializeQuotation(q);
    res.json({ success: true, quotation: serialized, data: serialized });
  } catch (err) {
    next(err);
  }
});

async function resolveUniqueQuoteNumber(preferredNumber) {
  const candidate = String(preferredNumber || "").trim();
  if (candidate) {
    const existing = await prisma.quotation.findUnique({
      where: { quoteNumber: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }

  const yr = new Date().getFullYear();
  const prefix = `ARU/Q/${yr}/`;
  const existingRows = await prisma.quotation.findMany({
    where: { quoteNumber: { startsWith: prefix } },
    select: { quoteNumber: true },
  });
  let maxSeq = 0;
  for (const row of existingRows) {
    const n = parseInt(String(row.quoteNumber || "").slice(prefix.length), 10);
    if (!Number.isNaN(n) && n > maxSeq) maxSeq = n;
  }
  const totalCount = await prisma.quotation.count();
  let nextSeq = Math.max(maxSeq, totalCount) + 1;

  while (true) {
    const nextNum = `${prefix}${String(nextSeq).padStart(4, "0")}`;
    const clash = await prisma.quotation.findUnique({
      where: { quoteNumber: nextNum },
      select: { id: true },
    });
    if (!clash) return nextNum;
    nextSeq += 1;
  }
}

function mapQuotationItems(rawItems) {
  const lineItems = Array.isArray(rawItems) ? rawItems : [];
  return lineItems.map((it) => {
    const qty = Number(it.quantity ?? 1) || 1;
    const unitPrice = Number(it.unitPrice ?? it.rate ?? 0) || 0;
    const gstPercent = Number(it.gstPercent ?? 18) || 18;
    const lineTotal = Number(it.lineTotal ?? it.amount ?? qty * unitPrice) || 0;
    const specSummary = it.specifications
      ? [it.specifications.carcass, it.specifications.shutter, it.specifications.finish].filter(Boolean).join(" | ")
      : "";
    return {
      itemName: String(it.itemName || it.name || it.room || "Interior Item").slice(0, 160),
      description: [it.description, specSummary, it.remarks].filter(Boolean).join(" — ") || null,
      quantity: qty,
      unitPrice,
      gstPercent,
      lineTotal,
    };
  });
}

function computeQuotationPricing(body, mappedItems) {
  const pricing = body.pricing || {};
  const itemsSum = mappedItems.reduce((sum, it) => sum + Number(it.lineTotal || 0), 0);
  const subtotal = Number(body.subtotal ?? pricing.subtotal ?? itemsSum) || itemsSum;
  const discountAmount = Number(body.discountAmount ?? pricing.discountAmount ?? 0) || 0;
  const taxAmount = Number(body.taxAmount ?? pricing.gstAmount ?? pricing.taxAmount ?? 0) || 0;
  const grandTotal =
    Number(body.grandTotal ?? pricing.grandTotal ?? Math.max(0, subtotal - discountAmount + taxAmount)) || 0;
  return { subtotal, discountAmount, taxAmount, grandTotal };
}

async function resolveQuotationCustomerId(body, currentCustomerId = null) {
  let resolvedCustomerId = body.customerId || body.clientId || currentCustomerId || null;
  const rawClient = body.client && typeof body.client === "object" ? body.client : {};
  const incomingClientName = String(rawClient.name || body.customerName || "").trim();
  const incomingClientPhone = String(rawClient.phone || body.customerPhone || "").trim();
  const incomingClientEmail = String(rawClient.email || body.customerEmail || "").trim();
  const incomingClientAddress = String(rawClient.address || body.siteLocation || "").trim();

  if (!resolvedCustomerId && body.leadId) {
    const existingLeadCustomer = await prisma.customer.findUnique({
      where: { leadId: body.leadId },
      select: { id: true },
    });
    if (existingLeadCustomer) {
      resolvedCustomerId = existingLeadCustomer.id;
    }
  }

  if (resolvedCustomerId && incomingClientName) {
    await prisma.customer.update({
      where: { id: resolvedCustomerId },
      data: {
        fullName: incomingClientName.slice(0, 120),
        ...(incomingClientPhone ? { phone: incomingClientPhone.slice(0, 30) } : {}),
        ...(incomingClientEmail ? { email: incomingClientEmail.slice(0, 150) } : {}),
        ...(incomingClientAddress ? { address: incomingClientAddress } : {}),
      },
    });
  } else if (!resolvedCustomerId && incomingClientName) {
    const newCustomer = await prisma.customer.create({
      data: {
        fullName: incomingClientName.slice(0, 120),
        phone: (incomingClientPhone || "—").slice(0, 30),
        email: incomingClientEmail ? incomingClientEmail.slice(0, 150) : null,
        address: incomingClientAddress || null,
        leadId: body.leadId || null,
      },
      select: { id: true },
    });
    resolvedCustomerId = newCustomer.id;
  }

  return resolvedCustomerId;
}

router.post("/quotations", async (req, res, next) => {
  try {
    const preferredQuoteNumber = req.body.quoteNumber || req.body.quotationNumber || "";
    const mappedItems = mapQuotationItems(req.body.items);
    const { subtotal, discountAmount, taxAmount, grandTotal } = computeQuotationPricing(req.body, mappedItems);
    const resolvedCustomerId = await resolveQuotationCustomerId(req.body);

    let quoteNumber = await resolveUniqueQuoteNumber(preferredQuoteNumber);
    let created = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        created = await prisma.quotation.create({
          data: {
            quoteNumber,
            leadId: req.body.leadId || null,
            customerId: resolvedCustomerId,
            title: (req.body.title || req.body.projectTitle || "Interior Quotation").trim(),
            subtotal,
            discountAmount,
            taxAmount,
            grandTotal,
            validUntil: req.body.validUntil ? new Date(req.body.validUntil) : null,
            items: mappedItems.length > 0 ? { create: mappedItems } : undefined,
            history: { create: { action: "CREATED", changedBy: req.user.name || req.user.email || "Admin", notes: "Quotation generated" } },
          },
          include: {
            items: true,
            history: true,
            customer: true,
            lead: { include: { assignedTo: { select: { fullName: true } } } },
          },
        });
        break;
      } catch (err) {
        if (err?.code === "P2002" && attempt < 2) {
          quoteNumber = await resolveUniqueQuoteNumber("");
          continue;
        }
        throw err;
      }
    }

    if (req.body.leadId) {
      const targetLead = await prisma.lead.findFirst({ where: { id: req.body.leadId, deletedAt: null } });
      if (targetLead && ["NEW", "QUALIFIED", "FLOOR_PLAN_UPDATED"].includes(targetLead.status)) {
        await prisma.lead.update({
          where: { id: targetLead.id },
          data: {
            status: "BOQ_SHARED",
            stageHistory: {
              create: {
                fromStage: targetLead.status,
                toStage: "BOQ_SHARED",
                changedBy: req.user?.name || req.user?.email || "Admin",
                notes: `BOQ ${quoteNumber} created`,
              },
            },
          },
        });
      }
    }

    const serialized = serializeQuotation(created);
    res.status(201).json({ success: true, data: serialized, quotation: serialized });
  } catch (err) {
    next(err);
  }
});

router.put("/quotations/:id", async (req, res, next) => {
  try {
    const existing = await prisma.quotation.findFirst({
      where: { id: req.params.id, deletedAt: null },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Quotation not found" });
    }

    const mappedItems = mapQuotationItems(req.body.items);
    const { subtotal, discountAmount, taxAmount, grandTotal } = computeQuotationPricing(req.body, mappedItems);
    const resolvedCustomerId = await resolveQuotationCustomerId(req.body, existing.customerId);

    const updated = await prisma.quotation.update({
      where: { id: existing.id },
      data: {
        leadId: req.body.leadId !== undefined ? req.body.leadId || null : existing.leadId,
        customerId: resolvedCustomerId,
        title: (req.body.title || req.body.projectTitle || existing.title || "Interior Quotation").trim(),
        subtotal,
        discountAmount,
        taxAmount,
        grandTotal,
        validUntil: req.body.validUntil ? new Date(req.body.validUntil) : existing.validUntil,
        items: {
          deleteMany: {},
          ...(mappedItems.length > 0 ? { create: mappedItems } : {}),
        },
        history: {
          create: {
            action: "UPDATED",
            changedBy: req.user?.name || req.user?.email || "Admin",
            notes: "Quotation updated",
          },
        },
      },
      include: {
        items: true,
        history: true,
        customer: true,
        lead: { include: { assignedTo: { select: { fullName: true } } } },
      },
    });

    const serialized = serializeQuotation(updated);
    res.json({ success: true, data: serialized, quotation: serialized });
  } catch (err) {
    next(err);
  }
});

router.patch("/quotations/:id/status", async (req, res, next) => {
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const q = await tx.quotation.update({ where: { id: req.params.id }, data: { status: req.body.status } });
      await tx.quotationHistory.create({
        data: { quotationId: q.id, action: req.body.status, changedBy: req.user.name, notes: req.body.notes || null },
      });
      return q;
    });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.post("/quotations/:id/convert-to-project", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    const project = await prisma.$transaction(async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: req.params.id } });
      if (!q) throw Object.assign(new Error("Quotation not found"), { statusCode: 404 });
      if (!q.customerId) throw Object.assign(new Error("Quotation must be linked to a customer"), { statusCode: 400 });

      await tx.quotation.update({ where: { id: q.id }, data: { status: "APPROVED" } });
      await tx.quotationHistory.create({
        data: { quotationId: q.id, action: "CONVERTED_TO_PROJECT", changedBy: req.user.name },
      });
      return tx.project.create({
        data: {
          name: req.body.name || q.title,
          customerId: q.customerId,
          budget: q.grandTotal,
          status: "PLANNING",
        },
      });
    });
    res.status(201).json({ success: true, data: project });
  } catch (err) {
    next(err);
  }
});

router.delete("/quotations/:id", requireRoles("ADMIN", "MANAGER"), async (req, res, next) => {
  try {
    await prisma.quotation.update({ where: { id: req.params.id }, data: { deletedAt: new Date() } });
    res.json({ success: true, message: "Quotation deleted" });
  } catch (err) {
    next(err);
  }
});

router.get("/payroll", requireRoles("ADMIN", "HR", "ACCOUNTANT"), async (_req, res, next) => {
  try {
    const employees = await prisma.employee.findMany({
      where: { deletedAt: null, status: "ACTIVE" },
      select: { id: true, employeeCode: true, fullName: true, designation: true, salary: true, department: { select: { name: true } } },
    });
    res.json({
      success: true,
      data: employees.map((e) => ({ ...e, _id: e.id, name: e.fullName, basicSalary: Number(e.salary || 0) })),
    });
  } catch (err) {
    next(err);
  }
});

// ── Transactions & Expenses (Restricted to Admin & Accountant) ───────────────
router.get("/transactions", requireRoles("ADMIN", "ACCOUNTANT"), async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const where = { deletedAt: null, ...(req.query.type ? { type: req.query.type } : {}) };
    const [items, total] = await Promise.all([
      prisma.transaction.findMany({ where, skip, take, orderBy: { transactionDate: "desc" } }),
      prisma.transaction.count({ where }),
    ]);
    res.json({ success: true, data: items, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.post("/transactions", requireRoles("ADMIN", "ACCOUNTANT"), async (req, res, next) => {
  try {
    const txn = await prisma.transaction.create({ data: req.body });
    res.status(201).json({ success: true, data: txn });
  } catch (err) {
    next(err);
  }
});

router.get("/transactions/summary", requireRoles("ADMIN", "ACCOUNTANT"), async (_req, res, next) => {
  try {
    const [incomeAgg, expenseAgg, count] = await Promise.all([
      prisma.transaction.aggregate({ where: { type: "INCOME", deletedAt: null }, _sum: { amount: true } }),
      prisma.expense.aggregate({ where: { deletedAt: null }, _sum: { amount: true } }),
      prisma.transaction.count({ where: { deletedAt: null } }),
    ]);
    res.json({
      success: true,
      data: {
        completedTotalAmount: Number(incomeAgg._sum.amount || 0),
        pendingTotalAmount: Number(expenseAgg._sum.amount || 0),
        totalCompletedCount: count,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/expenses", requireRoles("ADMIN", "ACCOUNTANT", "MANAGER"), async (req, res, next) => {
  try {
    const { page, limit, skip, take } = parsePagination(req.query);
    const where = { deletedAt: null };
    const [items, total] = await Promise.all([
      prisma.expense.findMany({ where, skip, take, orderBy: { expenseDate: "desc" }, include: { category: true } }),
      prisma.expense.count({ where }),
    ]);
    res.json({ success: true, data: items, meta: buildPageMeta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.post("/expenses", requireRoles("ADMIN", "ACCOUNTANT", "MANAGER"), async (req, res, next) => {
  try {
    const expense = await prisma.expense.create({
      data: {
        projectId: req.body.projectId || null,
        categoryId: req.body.categoryId || null,
        submittedBy: req.user.employee?.id || null,
        description: req.body.description || null,
        amount: req.body.amount,
        paymentMethod: req.body.paymentMethod || "BANK",
        receiptUrl: req.body.receiptUrl || null,
      },
    });
    res.status(201).json({ success: true, data: expense });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
