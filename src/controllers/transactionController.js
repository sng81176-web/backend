const mongoose = require("mongoose");
const Transaction = require("../models/Transaction");
const User = require("../models/User");
const Client = require("../models/Client");
const Quotation = require("../models/Quotation");
const Invoice = require("../models/Invoice");
const {
  generateTransactionId,
  calculateTransactionTotals,
} = require("../services/transactionService");
const { getEmployeeAdvanceSummary } = require("../services/payrollService");

/**
 * Build permission-scoped query for authenticated user
 */
function buildScopeQuery(req) {
  const query = {};
  const user = req.user;

  if (!user) return { _id: null }; // block unauthenticated

  const isSuperAdmin =
    user.role === "SUPER_ADMIN" || user.role?.toUpperCase() === "SUPER_ADMIN";
  const hasViewAll = user.permissions?.transactions?.viewAll === true;

  if (isSuperAdmin || hasViewAll) {
    // Full access to all transactions
    return query;
  }

  const roleUpper = (user.role || "").toUpperCase();
  const isAdmin =
    roleUpper === "ADMIN" ||
    (roleUpper !== "EMPLOYEE" && user.isAdminPanelEnabled === true);
  if (isAdmin) {
    // Admin scoped access: transactions where adminId is req.user._id OR createdBy req.user._id
    query.$or = [
      { adminId: user._id },
      { createdBy: user._id },
      { userId: user._id },
    ];
    return query;
  }

  // Employee/Staff access: transactions specific to their employeeId or userId
  query.$or = [
    { employeeId: user._id },
    { userId: user._id },
    { createdBy: user._id },
  ];
  return query;
}

/**
 * Apply filtering & search to Mongoose query
 */
function applyFiltersAndSearch(req, baseQuery) {
  const query = { ...baseQuery };
  const {
    dateRange,
    startDate,
    endDate,
    transactionType,
    direction,
    paymentMethod,
    status,
    employeeId,
    adminId,
    customerId,
    minAmount,
    maxAmount,
    search,
  } = req.query;

  // Date Range filter
  if (dateRange) {
    const now = new Date();
    let start, end;

    if (dateRange === "Today") {
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      end = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        23,
        59,
        59,
        999,
      );
    } else if (dateRange === "Yesterday") {
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      end = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - 1,
        23,
        59,
        59,
        999,
      );
    } else if (dateRange === "This Week") {
      const day = now.getDay();
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day);
      end = new Date();
    } else if (dateRange === "This Month") {
      start = new Date(now.getFullYear(), now.getMonth(), 1);
      end = new Date();
    } else if (dateRange === "Custom" && startDate && endDate) {
      start = new Date(startDate);
      end = new Date(endDate);
    }

    if (start && end) {
      query.transactionDate = { $gte: start, $lte: end };
    }
  } else if (startDate && endDate) {
    query.transactionDate = {
      $gte: new Date(startDate),
      $lte: new Date(endDate),
    };
  }

  // Direction (Paid vs Received) & Type & Method
  if (direction === "PAID") {
    query.transactionType = {
      $in: ["Payment Sent", "Advance Payment", "Salary Payment", "Refund"],
    };
  } else if (direction === "RECEIVED") {
    query.transactionType = {
      $in: ["Payment Received", "Quotation Payment", "Invoice Payment"],
    };
  } else if (direction === "UNPAID") {
    query.status = { $in: ["Pending", "Failed", "PENDING", "UNPAID"] };
  }
  if (transactionType && transactionType !== "ALL") {
    query.transactionType = transactionType;
  }
  if (paymentMethod && paymentMethod !== "ALL") {
    const escaped = paymentMethod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    query.paymentMethod = new RegExp(`^${escaped}$`, "i");
  }
  if (status && status !== "ALL") {
    query.status = status;
  }

  // Related User Filters
  if (employeeId && mongoose.Types.ObjectId.isValid(employeeId)) {
    query.employeeId = employeeId;
  }
  if (adminId && mongoose.Types.ObjectId.isValid(adminId)) {
    query.adminId = adminId;
  }
  if (customerId && mongoose.Types.ObjectId.isValid(customerId)) {
    query.customerId = customerId;
  }

  // Amount Range
  if (minAmount || maxAmount) {
    query.amount = {};
    if (minAmount) query.amount.$gte = Number(minAmount);
    if (maxAmount) query.amount.$lte = Number(maxAmount);
  }

  // Search by Text
  if (search && search.trim()) {
    const searchRegex = new RegExp(search.trim(), "i");
    const searchConditions = [
      { transactionId: searchRegex },
      { referenceId: searchRegex },
      { customerName: searchRegex },
      { employeeName: searchRegex },
      { adminName: searchRegex },
      { quotationRef: searchRegex },
      { invoiceRef: searchRegex },
      { description: searchRegex },
      { notes: searchRegex },
    ];

    if (query.$or) {
      query.$and = [{ $or: query.$or }, { $or: searchConditions }];
      delete query.$or;
    } else {
      query.$or = searchConditions;
    }
  }

  return query;
}

/**
 * GET /api/transactions
 */
exports.getTransactions = async (req, res, next) => {
  try {
    const scopeQuery = buildScopeQuery(req);
    const filterQuery = applyFiltersAndSearch(req, scopeQuery);

    const page = parseInt(req.query.page, 10) || 1;
    let limit = parseInt(req.query.limit, 10);
    const fetchAll =
      req.query.limit === "0" ||
      req.query.limit === "all" ||
      limit === 0 ||
      limit > 5000;
    if (isNaN(limit) || limit < 0) limit = 20;
    const skip = fetchAll ? 0 : (page - 1) * limit;

    let txQuery = Transaction.find(filterQuery)
      .populate("quotationId", "quotationNumber projectTitle")
      .populate("invoiceId", "invoiceNumber")
      .populate("customerId", "name company phone email")
      .populate("employeeId", "name email employeeId")
      .sort({ transactionDate: -1, createdAt: -1 });

    if (!fetchAll) {
      txQuery = txQuery.skip(skip).limit(limit);
    }

    const [
      transactions,
      total,
      empAgg,
      allCnt,
      paidCnt,
      unpaidCnt,
      receivedCnt,
    ] = await Promise.all([
      txQuery.lean(),
      Transaction.countDocuments(filterQuery),
      req.query.employeeId &&
      mongoose.Types.ObjectId.isValid(req.query.employeeId)
        ? Transaction.aggregate([
            { $match: filterQuery },
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                totalAmount: { $sum: { $ifNull: ["$amount", 0] } },
              },
            },
          ])
        : Promise.resolve([]),
      Transaction.countDocuments(scopeQuery),
      Transaction.countDocuments({
        ...scopeQuery,
        transactionType: {
          $in: ["Payment Sent", "Advance Payment", "Salary Payment", "Refund"],
        },
      }),
      Transaction.countDocuments({
        ...scopeQuery,
        status: { $in: ["Pending", "Failed", "PENDING", "UNPAID"] },
      }),
      Transaction.countDocuments({
        ...scopeQuery,
        transactionType: {
          $in: ["Payment Received", "Quotation Payment", "Invoice Payment"],
        },
      }),
    ]);

    const employeeStats =
      Array.isArray(empAgg) && empAgg.length > 0
        ? {
            count: empAgg[0].count || 0,
            totalAmount: empAgg[0].totalAmount || 0,
          }
        : req.query.employeeId
          ? { count: 0, totalAmount: 0 }
          : null;

    // Per-employee cumulative totals across all matching transactions (for table Total Amount column)
    const pageEmpIds = Array.from(
      new Set(
        transactions
          .map((t) =>
            t.employeeId && t.employeeId._id
              ? String(t.employeeId._id)
              : t.employeeId
                ? String(t.employeeId)
                : null,
          )
          .filter((id) => id && mongoose.Types.ObjectId.isValid(id)),
      ),
    ).map((id) => new mongoose.Types.ObjectId(id));

    const employeeTotals = {};
    if (pageEmpIds.length > 0) {
      const empTotalRows = await Transaction.aggregate([
        { $match: { ...scopeQuery, employeeId: { $in: pageEmpIds } } },
        {
          $group: {
            _id: "$employeeId",
            totalAmount: { $sum: { $ifNull: ["$amount", 0] } },
            count: { $sum: 1 },
          },
        },
      ]);
      for (const row of empTotalRows) {
        employeeTotals[String(row._id)] = {
          totalAmount: row.totalAmount || 0,
          count: row.count || 0,
        };
      }
    }

    res.status(200).json({
      success: true,
      count: transactions.length,
      total,
      page: fetchAll ? 1 : page,
      pages: fetchAll ? 1 : Math.ceil(total / limit),
      employeeStats,
      employeeTotals,
      directionCounts: {
        all: allCnt,
        paid: paidCnt,
        unpaid: unpaidCnt,
        received: receivedCnt,
      },
      data: transactions,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/summary
 */
exports.getTransactionSummary = async (req, res, next) => {
  try {
    const scopeQuery = buildScopeQuery(req);
    const filterQuery = applyFiltersAndSearch(req, scopeQuery);

    const [baseSummary, kpiAgg] = await Promise.all([
      calculateTransactionTotals(filterQuery),
      Transaction.aggregate([
        { $match: filterQuery },
        {
          $group: {
            _id: null,
            totalTransactions: { $sum: 1 },
            grossReceived: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      {
                        $in: [
                          "$status",
                          ["Completed", "PAID", "Partially Paid"],
                        ],
                      },
                      {
                        $in: [
                          "$transactionType",
                          [
                            "Payment Received",
                            "Quotation Payment",
                            "Invoice Payment",
                          ],
                        ],
                      },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
            totalAdvancePayments: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                      { $eq: ["$transactionType", "Advance Payment"] },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
            recoverableAmount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                      { $eq: ["$transactionType", "Advance Payment"] },
                      { $eq: ["$advanceRecoveryType", "RECOVERABLE"] },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
            outstandingRecoverable: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                      { $eq: ["$transactionType", "Advance Payment"] },
                      { $eq: ["$advanceRecoveryType", "RECOVERABLE"] },
                      { $ne: ["$recoveryStatus", "RECOVERED"] },
                    ],
                  },
                  {
                    $max: [
                      0,
                      {
                        $subtract: [
                          { $ifNull: ["$amount", 0] },
                          { $ifNull: ["$recoveredAmount", 0] },
                        ],
                      },
                    ],
                  },
                  0,
                ],
              },
            },
            nonRecoverableAmount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                      { $eq: ["$transactionType", "Advance Payment"] },
                      { $eq: ["$advanceRecoveryType", "NON_RECOVERABLE"] },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
            totalRefunds: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      { $eq: ["$status", "Refunded"] },
                      {
                        $and: [
                          { $eq: ["$transactionType", "Refund"] },
                          { $in: ["$status", ["Completed", "Refunded"]] },
                        ],
                      },
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
            pendingPayments: {
              $sum: {
                $cond: [
                  {
                    $in: [
                      "$status",
                      ["Pending", "PENDING", "UNPAID", "Partially Paid"],
                    ],
                  },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
          },
        },
      ]),
    ]);

    const kpi = kpiAgg[0] || {};
    const totalRefunds = kpi.totalRefunds ?? baseSummary?.refundedAmount ?? 0;
    const netReceived = Math.max(0, (kpi.grossReceived || 0) - totalRefunds);

    res.status(200).json({
      success: true,
      summary: {
        ...baseSummary,
        totalTransactions:
          kpi.totalTransactions ?? baseSummary?.totalCount ?? 0,
        totalAmountReceived: netReceived,
        grossAmountReceived: kpi.grossReceived || 0,
        totalAdvancePayments: kpi.totalAdvancePayments || 0,
        recoverableAmount: kpi.recoverableAmount || 0,
        outstandingRecoverable: kpi.outstandingRecoverable || 0,
        nonRecoverableAmount: kpi.nonRecoverableAmount || 0,
        totalRefunds,
        pendingPayments: kpi.pendingPayments ?? baseSummary?.pendingAmount ?? 0,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/:id
 */
exports.getTransactionById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Transaction ID" });
    }

    const scopeQuery = buildScopeQuery(req);
    const query = { _id: id, ...scopeQuery };

    const transaction = await Transaction.findOne(query)
      .populate("userId", "name email phone role")
      .populate("employeeId", "name email phone department designation")
      .populate("adminId", "name email phone")
      .populate("customerId", "name company phone email gstin")
      .populate("quotationId", "quotationNumber projectTitle pricing")
      .populate("invoiceId", "invoiceNumber amount status")
      .lean();

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found or access denied.",
      });
    }

    res.status(200).json({
      success: true,
      data: transaction,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/:id/timeline
 */
exports.getTransactionTimeline = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Transaction ID" });
    }

    const scopeQuery = buildScopeQuery(req);
    const transaction = await Transaction.findOne({ _id: id, ...scopeQuery })
      .select("transactionId status timeline")
      .lean();

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found or access denied.",
      });
    }

    res.status(200).json({
      success: true,
      transactionId: transaction.transactionId,
      currentStatus: transaction.status,
      timeline: transaction.timeline || [],
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/transactions
 */
exports.createTransaction = async (req, res, next) => {
  try {
    const {
      referenceId,
      employeeId,
      employeeName: inputEmployeeName,
      adminId,
      adminName: inputAdminName,
      customerId,
      customerName: inputCustomerName,
      quotationId,
      quotationRef: inputQuotationRef,
      invoiceId,
      invoiceRef: inputInvoiceRef,
      transactionType,
      paymentMethod,
      amount,
      currency,
      status,
      description,
      notes,
      mobileNumber,
      transactionDate,
      advanceRecoveryType,
      recoveryMode,
      targetPayrollMonth,
      customRecoveryAmount,
      idempotencyKey,
    } = req.body;

    if (!amount || isNaN(amount) || Number(amount) <= 0) {
      return res.status(400).json({
        success: false,
        message: "Valid transaction amount is required.",
      });
    }

    if (idempotencyKey && String(idempotencyKey).trim()) {
      const existingKey = await Transaction.findOne({
        idempotencyKey: String(idempotencyKey).trim(),
      }).lean();
      if (existingKey) {
        return res.status(409).json({
          success: false,
          message: `Duplicate request prevented (${existingKey.transactionId}).`,
          existingTransaction: existingKey,
        });
      }
    }

    // Duplicate transaction check via referenceId
    if (referenceId && referenceId.trim()) {
      const existingRef = await Transaction.findOne({
        referenceId: referenceId.trim(),
      }).lean();
      if (existingRef) {
        return res.status(409).json({
          success: false,
          message: `Duplicate transaction. Reference ID ${referenceId} already exists as ${existingRef.transactionId}.`,
          existingTransaction: existingRef,
        });
      }
    }

    // Generate unique sequential transaction ID
    const transactionId = await generateTransactionId();

    // Resolve Employee / Admin names
    let resolvedEmployeeName = (inputEmployeeName || "").trim();
    let resolvedEmployeeId =
      employeeId && mongoose.Types.ObjectId.isValid(employeeId)
        ? employeeId
        : undefined;
    if (resolvedEmployeeId) {
      const emp = await User.findById(resolvedEmployeeId).lean();
      if (emp) resolvedEmployeeName = emp.name;
    } else if (resolvedEmployeeName) {
      const emp = await User.findOne({
        name: new RegExp(
          "^" +
            resolvedEmployeeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
            "$",
          "i",
        ),
      }).lean();
      if (emp) resolvedEmployeeId = emp._id;
    }

    let resolvedAdminName = (inputAdminName || "").trim();
    let resolvedAdminId =
      adminId && mongoose.Types.ObjectId.isValid(adminId) ? adminId : undefined;
    if (resolvedAdminId) {
      const adm = await User.findById(resolvedAdminId).lean();
      if (adm) resolvedAdminName = adm.name;
    }

    // Resolve Customer Name & ID
    let resolvedCustomerName = (inputCustomerName || "").trim();
    let resolvedCustomerId =
      customerId && mongoose.Types.ObjectId.isValid(customerId)
        ? customerId
        : undefined;
    if (resolvedCustomerId) {
      const cust = await Client.findById(resolvedCustomerId).lean();
      if (cust) resolvedCustomerName = cust.name;
    } else if (resolvedCustomerName) {
      const cust = await Client.findOne({
        name: new RegExp(
          "^" +
            resolvedCustomerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
            "$",
          "i",
        ),
      }).lean();
      if (cust) resolvedCustomerId = cust._id;
    }

    // Resolve Quotation Ref & ID
    let resolvedQuotationRef = (inputQuotationRef || "").trim();
    let resolvedQuotationId =
      quotationId && mongoose.Types.ObjectId.isValid(quotationId)
        ? quotationId
        : undefined;
    if (resolvedQuotationId) {
      const q = await Quotation.findById(resolvedQuotationId).lean();
      if (q) resolvedQuotationRef = q.quotationNumber || resolvedQuotationRef;
    } else if (resolvedQuotationRef) {
      const q = await Quotation.findOne({
        quotationNumber: new RegExp(
          "^" +
            resolvedQuotationRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
            "$",
          "i",
        ),
      }).lean();
      if (q) resolvedQuotationId = q._id;
    }

    // Resolve Invoice Ref & ID
    let resolvedInvoiceRef = (inputInvoiceRef || "").trim();
    let resolvedInvoiceId =
      invoiceId && mongoose.Types.ObjectId.isValid(invoiceId)
        ? invoiceId
        : undefined;
    if (resolvedInvoiceId) {
      const inv = await Invoice.findById(resolvedInvoiceId).lean();
      if (inv) resolvedInvoiceRef = inv.invoiceNumber || resolvedInvoiceRef;
    } else if (resolvedInvoiceRef) {
      const inv = await Invoice.findOne({
        invoiceNumber: new RegExp(
          "^" + resolvedInvoiceRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
          "i",
        ),
      }).lean();
      if (inv) resolvedInvoiceId = inv._id;
    }

    const initStatus = status || "Completed";
    const resolvedType = transactionType || "Payment Received";
    const isAdvanceTx = resolvedType === "Advance Payment";
    const resolvedRecoveryType = isAdvanceTx
      ? String(advanceRecoveryType || "RECOVERABLE").toUpperCase() ===
        "NON_RECOVERABLE"
        ? "NON_RECOVERABLE"
        : "RECOVERABLE"
      : null;

    if (isAdvanceTx && !resolvedEmployeeId) {
      return res.status(400).json({
        success: false,
        message: "Valid Employee is required for Advance Payment.",
      });
    }

    const newTransaction = new Transaction({
      transactionId,
      referenceId: referenceId ? referenceId.trim() : "",
      idempotencyKey: idempotencyKey
        ? String(idempotencyKey).trim()
        : undefined,
      userId: req.user?._id,
      employeeId:
        resolvedEmployeeId ||
        (req.user?.role === "EMPLOYEE" ? req.user._id : undefined),
      employeeName:
        resolvedEmployeeName || (isAdvanceTx ? "" : req.user?.name || ""),
      adminId:
        resolvedAdminId ||
        (req.user?.role === "ADMIN" ? req.user._id : undefined),
      adminName:
        resolvedAdminName || (req.user?.role === "ADMIN" ? req.user.name : ""),
      customerId: resolvedCustomerId,
      customerName: resolvedCustomerName,
      quotationId: resolvedQuotationId,
      quotationRef: resolvedQuotationRef,
      invoiceId: resolvedInvoiceId,
      invoiceRef: resolvedInvoiceRef,
      transactionType: resolvedType,
      paymentMethod: paymentMethod || "UPI",
      amount: Number(amount),
      currency: currency || "INR",
      status: initStatus,
      description: description ? description.trim() : "",
      notes: notes ? notes.trim() : "",
      mobileNumber: mobileNumber ? mobileNumber.trim() : "",
      transactionDate: transactionDate ? new Date(transactionDate) : new Date(),
      ...(isAdvanceTx
        ? {
            advanceRecoveryType: resolvedRecoveryType,
            recoveryMode:
              resolvedRecoveryType === "NON_RECOVERABLE"
                ? "NONE"
                : recoveryMode || "CURRENT_PAYROLL",
            targetPayrollMonth: targetPayrollMonth
              ? String(targetPayrollMonth).trim()
              : "",
            customRecoveryAmount:
              customRecoveryAmount !== undefined &&
              customRecoveryAmount !== null &&
              customRecoveryAmount !== ""
                ? Math.max(0, Number(customRecoveryAmount))
                : null,
            recoveredAmount: 0,
            remainingBalance:
              resolvedRecoveryType === "RECOVERABLE" ? Number(amount) : 0,
          }
        : {}),
      createdBy: req.user?._id,
      createdByName: req.user?.name || "System",
      timeline: [
        {
          previousStatus: "",
          newStatus: initStatus,
          changedBy: req.user?._id,
          changedByName: req.user?.name || "System",
          changedAt: new Date(),
          reason: isAdvanceTx
            ? `Advance (${resolvedRecoveryType === "NON_RECOVERABLE" ? "Non-Recoverable Payment" : "Recoverable Advance"}) created.`
            : "Transaction created.",
        },
      ],
    });

    await newTransaction.save();

    // Populate references before sending response so frontend immediately has all data
    const populatedTransaction = await Transaction.findById(newTransaction._id)
      .populate("userId", "name email phone role")
      .populate(
        "employeeId",
        "name email phone employeeId department designation",
      )
      .populate("adminId", "name email phone")
      .populate("customerId", "name company phone email gstin")
      .populate("quotationId", "quotationNumber projectTitle pricing")
      .populate("invoiceId", "invoiceNumber amount status")
      .lean();

    // Socket.io Real-time emit
    const io = req.app.get("io");
    if (io) {
      io.emit("transaction_created", {
        id: newTransaction._id,
        transactionId: newTransaction.transactionId,
        amount: newTransaction.amount,
        status: newTransaction.status,
        transactionType: newTransaction.transactionType,
        employeeId: newTransaction.employeeId,
      });
      if (isAdvanceTx && newTransaction.employeeId) {
        io.emit("advance_updated", {
          employeeId: newTransaction.employeeId.toString(),
          transactionId: newTransaction.transactionId,
          advanceRecoveryType: newTransaction.advanceRecoveryType,
          amount: newTransaction.amount,
        });
      }
    }

    let advanceSummary = null;
    if (isAdvanceTx && newTransaction.employeeId) {
      advanceSummary = await getEmployeeAdvanceSummary(
        newTransaction.employeeId,
      );
    }

    res.status(201).json({
      success: true,
      message: `Transaction ${newTransaction.transactionId} created successfully.`,
      data: populatedTransaction || newTransaction,
      ...(advanceSummary ? { advanceSummary } : {}),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/transactions/:id
 */
exports.updateTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Transaction ID" });
    }

    const scopeQuery = buildScopeQuery(req);
    const transaction = await Transaction.findOne({ _id: id, ...scopeQuery });

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found or access denied.",
      });
    }

    const {
      status,
      description,
      notes,
      paymentMethod,
      transactionType,
      reason,
      amount,
      referenceId,
      customerName,
      employeeName,
      quotationRef,
      invoiceRef,
      quotationId,
      invoiceId,
    } = req.body;

    if (status && status !== transaction.status) {
      transaction.timeline.push({
        previousStatus: transaction.status,
        newStatus: status,
        changedBy: req.user?._id,
        changedByName: req.user?.name || "System",
        changedAt: new Date(),
        reason: reason || `Status updated to ${status}.`,
      });
      transaction.status = status;
    }

    if (
      amount !== undefined &&
      amount !== null &&
      amount !== "" &&
      !isNaN(Number(amount))
    ) {
      transaction.amount = Number(amount);
    }
    if (referenceId !== undefined)
      transaction.referenceId = String(referenceId || "").trim();
    if (customerName !== undefined) {
      const cName = String(customerName || "").trim();
      transaction.customerName = cName;
      if (cName && !transaction.customerId) {
        const cust = await Client.findOne({
          name: new RegExp(
            "^" + cName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
            "i",
          ),
        }).lean();
        if (cust) transaction.customerId = cust._id;
      }
    }
    if (employeeName !== undefined) {
      const eName = String(employeeName || "").trim();
      transaction.employeeName = eName;
      if (eName && !transaction.employeeId) {
        const emp = await User.findOne({
          name: new RegExp(
            "^" + eName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
            "i",
          ),
        }).lean();
        if (emp) transaction.employeeId = emp._id;
      }
    }
    if (quotationRef !== undefined) {
      const qRef = String(quotationRef || "").trim();
      transaction.quotationRef = qRef;
      if (qRef && !transaction.quotationId) {
        const q = await Quotation.findOne({
          quotationNumber: new RegExp(
            "^" + qRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
            "i",
          ),
        }).lean();
        if (q) transaction.quotationId = q._id;
      }
    }
    if (invoiceRef !== undefined) {
      const invRef = String(invoiceRef || "").trim();
      transaction.invoiceRef = invRef;
      if (invRef && !transaction.invoiceId) {
        const inv = await Invoice.findOne({
          invoiceNumber: new RegExp(
            "^" + invRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
            "i",
          ),
        }).lean();
        if (inv) transaction.invoiceId = inv._id;
      }
    }
    if (
      quotationId !== undefined &&
      mongoose.Types.ObjectId.isValid(quotationId)
    ) {
      transaction.quotationId = quotationId;
    }
    if (invoiceId !== undefined && mongoose.Types.ObjectId.isValid(invoiceId)) {
      transaction.invoiceId = invoiceId;
    }
    if (description !== undefined)
      transaction.description = String(description || "").trim();
    if (notes !== undefined) transaction.notes = String(notes || "").trim();
    if (paymentMethod !== undefined) transaction.paymentMethod = paymentMethod;
    if (transactionType !== undefined)
      transaction.transactionType = transactionType;

    await transaction.save();

    const populatedTransaction = await Transaction.findById(transaction._id)
      .populate("userId", "name email phone role")
      .populate("employeeId", "name email phone department designation")
      .populate("adminId", "name email phone")
      .populate("customerId", "name company phone email gstin")
      .populate("quotationId", "quotationNumber projectTitle pricing")
      .populate("invoiceId", "invoiceNumber amount status")
      .lean();

    // Socket.io Real-time emit
    const io = req.app.get("io");
    if (io) {
      io.emit("transaction_updated", {
        id: transaction._id,
        transactionId: transaction.transactionId,
        status: transaction.status,
      });
    }

    res.status(200).json({
      success: true,
      message: `Transaction ${transaction.transactionId} updated successfully.`,
      data: populatedTransaction || transaction,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/transactions/:id/refund
 */
exports.refundTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Transaction ID" });
    }

    const scopeQuery = buildScopeQuery(req);
    const transaction = await Transaction.findOne({ _id: id, ...scopeQuery });

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found or access denied.",
      });
    }

    if (transaction.status === "Refunded") {
      return res
        .status(400)
        .json({ success: false, message: "Transaction is already refunded." });
    }

    const prevStatus = transaction.status;
    transaction.status = "Refunded";

    transaction.timeline.push({
      previousStatus: prevStatus,
      newStatus: "Refunded",
      changedBy: req.user?._id,
      changedByName: req.user?.name || "System",
      changedAt: new Date(),
      reason: reason || "Refund executed by authorized user.",
    });

    await transaction.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("transaction_refunded", {
        id: transaction._id,
        transactionId: transaction.transactionId,
        amount: transaction.amount,
      });
    }

    res.status(200).json({
      success: true,
      message: `Transaction ${transaction.transactionId} refunded successfully.`,
      data: transaction,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/export
 */
exports.exportTransactions = async (req, res, next) => {
  try {
    const scopeQuery = buildScopeQuery(req);
    const filterQuery = applyFiltersAndSearch(req, scopeQuery);

    const transactions = await Transaction.find(filterQuery)
      .populate("quotationId", "quotationNumber projectTitle")
      .populate("invoiceId", "invoiceNumber")
      .populate("customerId", "name company phone email")
      .populate("employeeId", "name email employeeId")
      .sort({ transactionDate: -1, createdAt: -1 })
      .lean();

    const format = (req.query.format || "csv").toLowerCase();

    if (format === "csv") {
      let csv =
        "Transaction ID,Date,Employee/Admin,Customer,Type,Payment Method,Amount,Status,Reference ID,Quotation Ref,Invoice Ref,Recorded By,Description\n";
      transactions.forEach((tx) => {
        const d = tx.transactionDate
          ? new Date(tx.transactionDate).toISOString().split("T")[0]
          : "";
        const empAdmin = (
          tx.employeeName ||
          tx.employeeId?.name ||
          tx.adminName ||
          ""
        ).replace(/,/g, " ");
        const cust = (tx.customerName || tx.customerId?.name || "").replace(
          /,/g,
          " ",
        );
        const qRef = (
          tx.quotationRef ||
          tx.quotationId?.quotationNumber ||
          ""
        ).replace(/,/g, " ");
        const invRef = (
          tx.invoiceRef ||
          tx.invoiceId?.invoiceNumber ||
          ""
        ).replace(/,/g, " ");
        const recordedBy = (tx.createdByName || "").replace(/,/g, " ");
        const desc = (tx.description || "").replace(/,/g, " ");
        csv += `"${tx.transactionId}","${d}","${empAdmin}","${cust}","${tx.transactionType}","${tx.paymentMethod}",${tx.amount},"${tx.status}","${tx.referenceId || ""}","${qRef}","${invRef}","${recordedBy}","${desc}"\n`;
      });

      res.setHeader("Content-Type", "text/csv");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename=Transactions_${Date.now()}.csv`,
      );
      return res.status(200).send(csv);
    }

    res.status(200).json({
      success: true,
      count: transactions.length,
      data: transactions,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/transactions/:id
 */
exports.deleteTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Transaction ID" });
    }

    // Only Super Admin can delete transactions
    const userRole = (req.user?.role || "").toUpperCase();
    const userEmail = (req.user?.email || "").toLowerCase();
    const isSuper =
      userRole === "SUPER_ADMIN" ||
      userEmail ===
        (
          process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com"
        ).toLowerCase();

    if (!isSuper) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin is authorized to delete transactions.",
      });
    }

    const transaction = await Transaction.findByIdAndDelete(id);
    if (!transaction) {
      return res
        .status(404)
        .json({ success: false, message: "Transaction not found." });
    }

    // Socket.io Real-time emit
    const io = req.app.get("io");
    if (io) {
      io.emit("transaction_deleted", {
        id: transaction._id,
        transactionId: transaction.transactionId,
      });
    }

    res.status(200).json({
      success: true,
      message: `Transaction ${transaction.transactionId} deleted successfully.`,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/my-advances
 * Employee endpoint: strictly returns only the logged-in employee's Advance History & balances
 */
exports.getMyAdvances = async (req, res, next) => {
  try {
    const Payroll = require("../models/Payroll");
    const [summary, payrollAdvances] = await Promise.all([
      getEmployeeAdvanceSummary(req.user._id),
      Payroll.find({
        userId: req.user._id,
        "deductions.advance": { $gt: 0 },
      })
        .select("month deductions.advance status payment updatedAt createdAt")
        .sort({ month: -1 })
        .lean(),
    ]);

    let items = summary.transactions.slice().reverse();
    let totalAdvanceReceived = summary.totalAdvanceReceived;
    let totalRecoverableAdvance = summary.totalRecoverableAdvance;
    let totalRecovered = summary.totalRecovered;
    let outstandingBalance = summary.outstandingBalance;

    // Fallback: if admin recorded advance directly in Payroll without an Advance Payment transaction,
    // surface those payroll advance entries so the employee still sees them in My Advances.
    if (items.length === 0 && payrollAdvances.length > 0) {
      items = payrollAdvances.map((p) => {
        const amt = Math.max(0, Number(p.deductions?.advance) || 0);
        const isPaid =
          p.status === "PAID" || p.payment?.paymentStatus === "PAID";
        return {
          _id: p._id,
          transactionId: `PAY-ADV-${p.month}`,
          transactionType: "Advance Payment",
          amount: amt,
          paymentMethod: p.payment?.paymentMethod || "Payroll",
          status: isPaid ? "Completed" : "Pending",
          advanceRecoveryType: "RECOVERABLE",
          recoveryMode: "CURRENT_PAYROLL",
          recoveredAmount: amt,
          remainingBalance: 0,
          recoveryStatus: "RECOVERED",
          description: `Payroll Advance (${p.month})`,
          transactionDate: p.payment?.paymentDate || p.updatedAt || p.createdAt,
        };
      });
      const sumAmt = items.reduce((acc, it) => acc + it.amount, 0);
      totalAdvanceReceived = sumAmt;
      totalRecoverableAdvance = sumAmt;
      totalRecovered = sumAmt;
      outstandingBalance = 0;
    }

    res.status(200).json({
      success: true,
      employeeId: req.user._id,
      employeeName: req.user.name,
      summary: {
        totalAdvanceReceived,
        totalRecoverableAdvance,
        totalNonRecoverablePayment: summary.totalNonRecoverablePayment,
        totalRecovered,
        outstandingBalance,
      },
      data: items,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/employee-advance-summary/:employeeId
 * Admin or self endpoint to inspect an employee's advance ledger & outstanding balance
 */
exports.getEmployeeAdvanceSummaryHandler = async (req, res, next) => {
  try {
    const { employeeId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(employeeId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid employee ID." });
    }

    const roleUpper = (req.user?.role || "").toUpperCase();
    const isAdmin = roleUpper === "ADMIN" || roleUpper === "SUPER_ADMIN";
    if (!isAdmin && req.user._id.toString() !== employeeId) {
      return res
        .status(403)
        .json({
          success: false,
          message:
            "Not authorized to inspect another employee's advance ledger.",
        });
    }

    const emp = await User.findById(employeeId)
      .select("name email employeeId department designation salary")
      .lean();
    if (!emp) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const summary = await getEmployeeAdvanceSummary(employeeId);
    res.status(200).json({
      success: true,
      employee: emp,
      summary: {
        totalAdvanceReceived: summary.totalAdvanceReceived,
        totalRecoverableAdvance: summary.totalRecoverableAdvance,
        totalNonRecoverablePayment: summary.totalNonRecoverablePayment,
        totalRecovered: summary.totalRecovered,
        outstandingBalance: summary.outstandingBalance,
      },
      data: summary.transactions.slice().reverse(),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/transactions/employee-advance
 * Super Admin / Authorized Admin endpoint to issue an employee advance (Recoverable or Non-Recoverable).
 * Multiple advances to the same employee within 1-2 days (or same day) are always permitted.
 */
exports.createEmployeeAdvance = async (req, res, next) => {
  try {
    const {
      employeeId,
      amount,
      transactionDate,
      paymentMethod,
      remarks,
      notes,
      description,
      advanceRecoveryType,
      recoveryMode,
      targetPayrollMonth,
      customRecoveryAmount,
      referenceId,
      idempotencyKey,
    } = req.body;

    if (!employeeId || !mongoose.Types.ObjectId.isValid(employeeId)) {
      return res
        .status(400)
        .json({ success: false, message: "Valid employeeId is required." });
    }

    const emp = await User.findById(employeeId)
      .select("name email employeeId department designation salary")
      .lean();
    if (!emp) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const numAmount = Number(amount);
    if (!amount || isNaN(numAmount) || numAmount <= 0) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Valid advance amount (> 0) is required.",
        });
    }

    const normalizedType = String(advanceRecoveryType || "")
      .toUpperCase()
      .trim();
    if (!["RECOVERABLE", "NON_RECOVERABLE"].includes(normalizedType)) {
      return res.status(400).json({
        success: false,
        message:
          "Recovery type is mandatory: select RECOVERABLE or NON_RECOVERABLE.",
      });
    }

    if (idempotencyKey && String(idempotencyKey).trim()) {
      const existingKey = await Transaction.findOne({
        idempotencyKey: String(idempotencyKey).trim(),
      }).lean();
      if (existingKey) {
        return res.status(409).json({
          success: false,
          message: `Duplicate request prevented (${existingKey.transactionId}).`,
          existingTransaction: existingKey,
        });
      }
    }

    if (referenceId && String(referenceId).trim()) {
      const existingRef = await Transaction.findOne({
        referenceId: String(referenceId).trim(),
      }).lean();
      if (existingRef) {
        return res.status(409).json({
          success: false,
          message: `Reference ID ${referenceId} already exists (${existingRef.transactionId}).`,
          existingTransaction: existingRef,
        });
      }
    }

    const allowedModes = [
      "CURRENT_PAYROLL",
      "NEXT_SALARY",
      "PARTIAL",
      "CUSTOM",
    ];
    const resolvedMode =
      normalizedType === "NON_RECOVERABLE"
        ? "NONE"
        : allowedModes.includes(String(recoveryMode || "").toUpperCase())
          ? String(recoveryMode).toUpperCase()
          : "CURRENT_PAYROLL";

    let resolvedCustomAmt = null;
    if (resolvedMode === "PARTIAL" || resolvedMode === "CUSTOM") {
      if (
        customRecoveryAmount !== undefined &&
        customRecoveryAmount !== null &&
        customRecoveryAmount !== ""
      ) {
        resolvedCustomAmt = Math.min(
          numAmount,
          Math.max(0, Number(customRecoveryAmount) || 0),
        );
      }
    }

    const parsedDate = transactionDate ? new Date(transactionDate) : new Date();
    const txMonth = `${parsedDate.getUTCFullYear()}-${String(parsedDate.getUTCMonth() + 1).padStart(2, "0")}`;
    let resolvedTargetMonth = targetPayrollMonth
      ? String(targetPayrollMonth).trim()
      : "";
    if (!resolvedTargetMonth && resolvedMode === "NEXT_SALARY") {
      const next = new Date(
        Date.UTC(parsedDate.getUTCFullYear(), parsedDate.getUTCMonth() + 1, 1),
      );
      resolvedTargetMonth = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
    } else if (!resolvedTargetMonth && resolvedMode === "CURRENT_PAYROLL") {
      resolvedTargetMonth = txMonth;
    }

    const finalRemarks = String(remarks || notes || description || "").trim();
    const transactionId = await generateTransactionId();

    const newTx = new Transaction({
      transactionId,
      referenceId: referenceId ? String(referenceId).trim() : "",
      idempotencyKey: idempotencyKey
        ? String(idempotencyKey).trim()
        : undefined,
      userId: req.user._id,
      employeeId: emp._id,
      employeeName: emp.name,
      adminId: req.user._id,
      adminName: req.user.name,
      transactionType: "Advance Payment",
      paymentMethod: paymentMethod || "CASH",
      amount: numAmount,
      currency: "INR",
      status: "Completed",
      description:
        finalRemarks ||
        `${normalizedType === "NON_RECOVERABLE" ? "Non-Recoverable Payment" : "Recoverable Advance"} to ${emp.name}`,
      notes: finalRemarks,
      transactionDate: parsedDate,
      advanceRecoveryType: normalizedType,
      recoveryMode: resolvedMode,
      targetPayrollMonth: resolvedTargetMonth,
      customRecoveryAmount: resolvedCustomAmt,
      recoveredAmount: 0,
      remainingBalance: normalizedType === "RECOVERABLE" ? numAmount : 0,
      recoveryStatus:
        normalizedType === "RECOVERABLE" ? "PENDING" : "NON_RECOVERABLE",
      createdBy: req.user._id,
      createdByName: req.user.name,
      timeline: [
        {
          previousStatus: "",
          newStatus: "Completed",
          changedBy: req.user._id,
          changedByName: req.user.name,
          changedAt: new Date(),
          reason: `Employee advance (${normalizedType}) of ₹${numAmount} issued by ${req.user.name}.${finalRemarks ? ` Remarks: ${finalRemarks}` : ""}`,
        },
      ],
    });

    await newTx.save();

    const populated = await Transaction.findById(newTx._id)
      .populate(
        "employeeId",
        "name email phone employeeId department designation",
      )
      .populate("createdBy", "name email")
      .lean();

    const summary = await getEmployeeAdvanceSummary(emp._id);

    try {
      const AuditLog = require("../models/AuditLog");
      await AuditLog.create({
        userId: req.user._id,
        userName: req.user.name,
        userRole: req.user.role,
        action: "EMPLOYEE_ADVANCE_CREATED",
        description: `Issued ₹${numAmount} (${normalizedType}) advance (${transactionId}) to ${emp.name} (${emp.employeeId || emp._id})`,
        newValue: {
          transactionId,
          employeeId: emp._id,
          amount: numAmount,
          advanceRecoveryType: normalizedType,
          recoveryMode: resolvedMode,
          outstandingBalance: summary.outstandingBalance,
        },
      });
    } catch (auditErr) {
      console.warn(
        "AuditLog warning in createEmployeeAdvance:",
        auditErr.message,
      );
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("transaction_created", {
        id: newTx._id,
        transactionId: newTx.transactionId,
        amount: newTx.amount,
        status: newTx.status,
        transactionType: newTx.transactionType,
        employeeId: emp._id.toString(),
      });
      io.emit("advance_updated", {
        employeeId: emp._id.toString(),
        transactionId: newTx.transactionId,
        advanceRecoveryType: normalizedType,
        amount: numAmount,
        outstandingBalance: summary.outstandingBalance,
      });
    }

    res.status(201).json({
      success: true,
      message: `Advance ${transactionId} (₹${numAmount}) recorded for ${emp.name}.`,
      data: populated || newTx,
      summary: {
        totalAdvanceReceived: summary.totalAdvanceReceived,
        totalRecoverableAdvance: summary.totalRecoverableAdvance,
        totalNonRecoverablePayment: summary.totalNonRecoverablePayment,
        totalRecovered: summary.totalRecovered,
        outstandingBalance: summary.outstandingBalance,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/transactions/:id/recovery-settings
 * Update recovery settings (mode, target month, custom amount, or type) for an Advance Payment
 */
exports.updateAdvanceRecoverySettings = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Transaction ID." });
    }

    const tx = await Transaction.findById(id);
    if (!tx || tx.transactionType !== "Advance Payment") {
      return res
        .status(404)
        .json({ success: false, message: "Advance transaction not found." });
    }

    if (
      (tx.recoveredAmount || 0) >= (tx.amount || 0) &&
      tx.advanceRecoveryType === "RECOVERABLE"
    ) {
      return res.status(400).json({
        success: false,
        message:
          "This advance has already been fully recovered and cannot be modified.",
      });
    }

    const {
      advanceRecoveryType,
      recoveryMode,
      targetPayrollMonth,
      customRecoveryAmount,
      remarks,
      notes,
    } = req.body;

    if (advanceRecoveryType) {
      const nextType = String(advanceRecoveryType).toUpperCase().trim();
      if (!["RECOVERABLE", "NON_RECOVERABLE"].includes(nextType)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid advanceRecoveryType." });
      }
      if (nextType === "NON_RECOVERABLE" && (tx.recoveredAmount || 0) > 0) {
        return res.status(400).json({
          success: false,
          message:
            "Cannot convert to Non-Recoverable after salary recovery has already started.",
        });
      }
      tx.advanceRecoveryType = nextType;
    }

    if (tx.advanceRecoveryType === "NON_RECOVERABLE") {
      tx.recoveryMode = "NONE";
      tx.customRecoveryAmount = null;
      tx.remainingBalance = 0;
      tx.recoveryStatus = "NON_RECOVERABLE";
    } else {
      if (recoveryMode) {
        const modeUpper = String(recoveryMode).toUpperCase().trim();
        if (
          ["CURRENT_PAYROLL", "NEXT_SALARY", "PARTIAL", "CUSTOM"].includes(
            modeUpper,
          )
        ) {
          tx.recoveryMode = modeUpper;
        }
      }
      if (targetPayrollMonth !== undefined) {
        tx.targetPayrollMonth = String(targetPayrollMonth || "").trim();
      }
      if (customRecoveryAmount !== undefined) {
        const rem = Math.max(
          0,
          Number(tx.amount || 0) - Number(tx.recoveredAmount || 0),
        );
        tx.customRecoveryAmount =
          customRecoveryAmount === null || customRecoveryAmount === ""
            ? null
            : Math.min(rem, Math.max(0, Number(customRecoveryAmount) || 0));
      }
      tx.remainingBalance = Math.max(
        0,
        Number(tx.amount || 0) - Number(tx.recoveredAmount || 0),
      );
      tx.recoveryStatus =
        tx.remainingBalance <= 0
          ? "RECOVERED"
          : (tx.recoveredAmount || 0) > 0
            ? "PARTIAL"
            : "PENDING";
    }

    const noteText = remarks !== undefined ? remarks : notes;
    if (noteText !== undefined) {
      tx.notes = String(noteText || "").trim();
    }

    tx.timeline.push({
      previousStatus: tx.status,
      newStatus: tx.status,
      changedBy: req.user._id,
      changedByName: req.user.name,
      changedAt: new Date(),
      reason: `Recovery settings updated by ${req.user.name}: type=${tx.advanceRecoveryType}, mode=${tx.recoveryMode}${tx.customRecoveryAmount != null ? `, customAmt=₹${tx.customRecoveryAmount}` : ""}.`,
    });

    await tx.save();

    const summary = tx.employeeId
      ? await getEmployeeAdvanceSummary(tx.employeeId)
      : null;
    const io = req.app.get("io");
    if (io && tx.employeeId) {
      io.emit("advance_updated", {
        employeeId: tx.employeeId.toString(),
        transactionId: tx.transactionId,
        advanceRecoveryType: tx.advanceRecoveryType,
        outstandingBalance: summary?.outstandingBalance ?? tx.remainingBalance,
      });
    }

    res.status(200).json({
      success: true,
      message: `Advance recovery settings updated for ${tx.transactionId}.`,
      data: tx,
      ...(summary
        ? {
            summary: {
              totalAdvanceReceived: summary.totalAdvanceReceived,
              totalRecoverableAdvance: summary.totalRecoverableAdvance,
              totalNonRecoverablePayment: summary.totalNonRecoverablePayment,
              totalRecovered: summary.totalRecovered,
              outstandingBalance: summary.outstandingBalance,
            },
          }
        : {}),
    });
  } catch (error) {
    next(error);
  }
};

exports.getClientAdvances = async (req, res, next) => {
  try {
    const advances = await Transaction.find({
      transactionType: "Advance Payment",
      advanceCategory: "CLIENT",
    })
      .populate("customerId", "name phone email")
      .populate("projectId", "name projectId")
      .sort({ transactionDate: -1, createdAt: -1 });

    res.status(200).json({
      success: true,
      count: advances.length,
      data: advances,
    });
  } catch (error) {
    next(error);
  }
};

exports.createClientAdvance = async (req, res, next) => {
  try {
    const {
      customerId,
      customerName,
      projectId,
      projectName,
      agreedAmount,
      amount,
      transactionDate,
      paymentMethod,
      referenceId,
      remarks,
      idempotencyKey,
    } = req.body;

    const numAmount = Number(amount);
    if (!amount || isNaN(numAmount) || numAmount <= 0) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Valid advance amount (> 0) is required.",
        });
    }

    if (idempotencyKey && String(idempotencyKey).trim()) {
      const existingKey = await Transaction.findOne({
        idempotencyKey: String(idempotencyKey).trim(),
      }).lean();
      if (existingKey) {
        return res.status(409).json({
          success: false,
          message: `Duplicate request prevented (${existingKey.transactionId}).`,
          existingTransaction: existingKey,
        });
      }
    }

    if (referenceId && String(referenceId).trim()) {
      const existingRef = await Transaction.findOne({
        referenceId: String(referenceId).trim(),
      }).lean();
      if (existingRef) {
        return res.status(409).json({
          success: false,
          message: `Reference ID ${referenceId} already exists (${existingRef.transactionId}).`,
          existingTransaction: existingRef,
        });
      }
    }

    let resolvedCustomerName = String(customerName || "").trim();
    if (customerId && mongoose.Types.ObjectId.isValid(customerId)) {
      const Client = require("../models/Client");
      const clientDoc = await Client.findById(customerId).select("name").lean();
      if (clientDoc) resolvedCustomerName = clientDoc.name;
    }

    let resolvedProjectName = String(projectName || "").trim();
    if (projectId && mongoose.Types.ObjectId.isValid(projectId)) {
      const Project = require("../models/Project");
      const projDoc = await Project.findById(projectId).select("name").lean();
      if (projDoc) resolvedProjectName = projDoc.name;
    }

    const totalAgreed = Math.max(numAmount, Number(agreedAmount) || numAmount);
    const remaining = Math.max(0, totalAgreed - numAmount);
    const txId = await generateTransactionId();
    const parsedDate = transactionDate ? new Date(transactionDate) : new Date();

    const tx = await Transaction.create({
      transactionId: txId,
      referenceId: referenceId ? String(referenceId).trim() : "",
      idempotencyKey: idempotencyKey
        ? String(idempotencyKey).trim()
        : undefined,
      customerId:
        customerId && mongoose.Types.ObjectId.isValid(customerId)
          ? customerId
          : undefined,
      customerName: resolvedCustomerName || "Client",
      projectId:
        projectId && mongoose.Types.ObjectId.isValid(projectId)
          ? projectId
          : undefined,
      projectName: resolvedProjectName,
      transactionType: "Advance Payment",
      advanceCategory: "CLIENT",
      paymentMethod: paymentMethod || "UPI",
      agreedAmount: totalAgreed,
      amount: numAmount,
      remainingBalance: remaining,
      status: remaining <= 0 ? "Completed" : "Partially Paid",
      transactionDate: parsedDate,
      description: `Client Advance${resolvedProjectName ? ` - ${resolvedProjectName}` : ""}`,
      notes: String(remarks || "").trim(),
      adminId: req.user._id,
      adminName: req.user.name,
      partialPayments: [
        {
          amount: numAmount,
          paymentMethod: paymentMethod || "UPI",
          referenceId: referenceId ? String(referenceId).trim() : "",
          paymentDate: parsedDate,
          remarks: String(remarks || "").trim() || "Initial advance payment",
          recordedBy: req.user._id,
          recordedByName: req.user.name,
        },
      ],
      timeline: [
        {
          previousStatus: "",
          newStatus: remaining <= 0 ? "Completed" : "Partially Paid",
          changedBy: req.user._id,
          changedByName: req.user.name,
          changedAt: new Date(),
          reason: `Client advance ₹${numAmount} recorded against agreed ₹${totalAgreed}.`,
        },
      ],
    });

    const io = req.app.get("io");
    if (io) {
      io.emit("transaction_updated", {
        type: "CLIENT_ADVANCE_CREATED",
        transaction: tx,
      });
    }

    res.status(201).json({
      success: true,
      message: `Client advance ${tx.transactionId} recorded.`,
      data: tx,
    });
  } catch (error) {
    next(error);
  }
};

exports.recordPartialPayment = async (req, res, next) => {
  try {
    const { amount, paymentMethod, referenceId, paymentDate, remarks } =
      req.body;
    const addAmount = Number(amount);
    if (!amount || isNaN(addAmount) || addAmount <= 0) {
      return res
        .status(400)
        .json({
          success: false,
          message: "Valid partial payment amount (> 0) is required.",
        });
    }

    const tx = await Transaction.findById(req.params.id);
    if (!tx) {
      return res
        .status(404)
        .json({ success: false, message: "Transaction not found." });
    }

    const agreed = Math.max(
      Number(tx.agreedAmount) || Number(tx.amount) || 0,
      Number(tx.amount) + addAmount,
    );
    const prevPaid = Number(tx.amount) || 0;
    const newPaid = prevPaid + addAmount;
    const newRemaining = Math.max(0, agreed - newPaid);
    const prevStatus = tx.status;

    tx.agreedAmount = agreed;
    tx.amount = newPaid;
    tx.remainingBalance = newRemaining;
    tx.status = newRemaining <= 0 ? "Completed" : "Partially Paid";
    if (!tx.partialPayments) tx.partialPayments = [];
    tx.partialPayments.push({
      amount: addAmount,
      paymentMethod: paymentMethod || tx.paymentMethod || "UPI",
      referenceId: referenceId ? String(referenceId).trim() : "",
      paymentDate: paymentDate ? new Date(paymentDate) : new Date(),
      remarks: String(remarks || "").trim(),
      recordedBy: req.user._id,
      recordedByName: req.user.name,
    });
    tx.timeline.push({
      previousStatus: prevStatus,
      newStatus: tx.status,
      changedBy: req.user._id,
      changedByName: req.user.name,
      changedAt: new Date(),
      reason: `Partial payment of ₹${addAmount} recorded. Total paid: ₹${newPaid}, Remaining: ₹${newRemaining}.`,
    });

    await tx.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("transaction_updated", {
        type: "PARTIAL_PAYMENT",
        transaction: tx,
      });
    }

    res.status(200).json({
      success: true,
      message: `Partial payment of ₹${addAmount} added.`,
      data: tx,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/employee-summary
 * Employee-wise payment aggregation using MongoDB pipeline
 */
exports.getEmployeeWisePaymentSummary = async (req, res, next) => {
  try {
    const scopeQuery = buildScopeQuery(req);
    const filterQuery = applyFiltersAndSearch(req, scopeQuery);

    const rows = await Transaction.aggregate([
      {
        $match: {
          ...filterQuery,
          $or: [
            { employeeId: { $ne: null } },
            { adminId: { $ne: null } },
            { userId: { $ne: null } },
          ],
        },
      },
      {
        $addFields: {
          effectiveEmployeeId: {
            $ifNull: ["$employeeId", { $ifNull: ["$adminId", "$userId"] }],
          },
        },
      },
      {
        $group: {
          _id: "$effectiveEmployeeId",
          totalTransactions: { $sum: 1 },
          totalPaymentAmount: {
            $sum: {
              $cond: [
                { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          totalAdvancePayments: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                    { $eq: ["$transactionType", "Advance Payment"] },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          salaryPaid: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                    { $eq: ["$transactionType", "Salary Payment"] },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          totalPaymentReceived: {
            $sum: {
              $cond: [
                {
                  $and: [
                    {
                      $in: ["$status", ["Completed", "PAID", "Partially Paid"]],
                    },
                    {
                      $in: [
                        "$transactionType",
                        [
                          "Payment Received",
                          "Quotation Payment",
                          "Invoice Payment",
                        ],
                      ],
                    },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          recoverableAmount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                    { $eq: ["$transactionType", "Advance Payment"] },
                    { $eq: ["$advanceRecoveryType", "RECOVERABLE"] },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          nonRecoverableAmount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                    { $eq: ["$transactionType", "Advance Payment"] },
                    { $eq: ["$advanceRecoveryType", "NON_RECOVERABLE"] },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          outstandingAmount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                    { $eq: ["$transactionType", "Advance Payment"] },
                    { $eq: ["$advanceRecoveryType", "RECOVERABLE"] },
                    { $ne: ["$recoveryStatus", "RECOVERED"] },
                  ],
                },
                {
                  $max: [
                    0,
                    {
                      $subtract: [
                        { $ifNull: ["$amount", 0] },
                        { $ifNull: ["$recoveredAmount", 0] },
                      ],
                    },
                  ],
                },
                0,
              ],
            },
          },
          refundAmount: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ["$status", "Refunded"] },
                    {
                      $and: [
                        { $eq: ["$transactionType", "Refund"] },
                        { $in: ["$status", ["Completed", "Refunded"]] },
                      ],
                    },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          lastTransactionDate: { $max: "$transactionDate" },
        },
      },
      {
        $lookup: {
          from: "users",
          localField: "_id",
          foreignField: "_id",
          as: "employee",
        },
      },
      { $unwind: { path: "$employee", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          employeeId: "$_id",
          employeeCode: { $ifNull: ["$employee.employeeId", ""] },
          employeeName: { $ifNull: ["$employee.name", "Employee"] },
          department: { $ifNull: ["$employee.department", ""] },
          designation: { $ifNull: ["$employee.designation", ""] },
          phone: { $ifNull: ["$employee.phone", ""] },
          email: { $ifNull: ["$employee.email", ""] },
          totalTransactions: 1,
          totalPaymentAmount: 1,
          salaryPaid: 1,
          totalAdvancePayments: 1,
          totalPaymentReceived: 1,
          recoverableAmount: 1,
          nonRecoverableAmount: 1,
          outstandingAmount: 1,
          refundAmount: 1,
          lastTransactionDate: 1,
        },
      },
      { $sort: { totalPaymentAmount: -1, totalTransactions: -1 } },
    ]);

    res.status(200).json({
      success: true,
      count: rows.length,
      data: rows,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/employee-summary/:employeeId
 * Detailed payment profile, customer-wise breakdown, refunds, and date-wise history for an employee
 */
exports.getEmployeePaymentDetails = async (req, res, next) => {
  try {
    const { employeeId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(employeeId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Employee ID." });
    }

    const scopeQuery = buildScopeQuery(req);
    const empObjId = new mongoose.Types.ObjectId(employeeId);
    const baseFilter = applyFiltersAndSearch(req, {
      ...scopeQuery,
      $or: [
        { employeeId: empObjId },
        { adminId: empObjId },
        { userId: empObjId },
      ],
    });

    const [employee, transactions, customerBreakdown] = await Promise.all([
      User.findById(employeeId)
        .select(
          "name email phone employeeId department designation role status",
        )
        .lean(),
      Transaction.find(baseFilter)
        .populate("customerId", "name company phone")
        .populate("quotationId", "quotationNumber")
        .populate("invoiceId", "invoiceNumber")
        .sort({ transactionDate: -1, createdAt: -1 })
        .lean(),
      Transaction.aggregate([
        {
          $match: {
            ...baseFilter,
            $or: [
              { customerId: { $ne: null } },
              { customerName: { $nin: ["", null] } },
            ],
          },
        },
        {
          $group: {
            _id: {
              $ifNull: ["$customerName", "Walk-in / Client"],
            },
            totalAmount: {
              $sum: {
                $cond: [
                  { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                  { $ifNull: ["$amount", 0] },
                  0,
                ],
              },
            },
            count: { $sum: 1 },
            lastDate: { $max: "$transactionDate" },
          },
        },
        { $sort: { totalAmount: -1 } },
      ]),
    ]);

    const summary = {
      totalTransactions: transactions.length,
      totalPaymentAmount: 0,
      salaryPaid: 0,
      totalAdvancePayments: 0,
      totalPaymentReceived: 0,
      recoverableAmount: 0,
      nonRecoverableAmount: 0,
      outstandingAmount: 0,
      refundAmount: 0,
    };
    const refundHistory = [];

    for (const tx of transactions) {
      const amt = Number(tx.amount || 0);
      const isFailed = ["Failed", "Cancelled"].includes(tx.status);
      if (!isFailed) {
        summary.totalPaymentAmount += amt;
        if (tx.transactionType === "Salary Payment") {
          summary.salaryPaid += amt;
        }
        if (tx.transactionType === "Advance Payment") {
          summary.totalAdvancePayments += amt;
          if (tx.advanceRecoveryType === "RECOVERABLE") {
            summary.recoverableAmount += amt;
            if (tx.recoveryStatus !== "RECOVERED") {
              summary.outstandingAmount += Math.max(
                0,
                amt - Number(tx.recoveredAmount || 0),
              );
            }
          } else {
            summary.nonRecoverableAmount += amt;
          }
        }
        if (
          ["Completed", "PAID", "Partially Paid"].includes(tx.status) &&
          ["Payment Received", "Quotation Payment", "Invoice Payment"].includes(
            tx.transactionType,
          )
        ) {
          summary.totalPaymentReceived += amt;
        }
      }
      if (tx.status === "Refunded" || tx.transactionType === "Refund") {
        summary.refundAmount += amt;
        refundHistory.push(tx);
      }
    }

    res.status(200).json({
      success: true,
      employee: employee || { _id: employeeId, name: "Employee" },
      summary,
      customerBreakdown: customerBreakdown.map((c) => ({
        customerName: c._id,
        totalAmount: c.totalAmount || 0,
        count: c.count || 0,
        lastDate: c.lastDate,
      })),
      refundHistory,
      transactions,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/client-summary
 * Client-wise payment aggregation using MongoDB pipeline
 */
exports.getClientWisePaymentSummary = async (req, res, next) => {
  try {
    const scopeQuery = buildScopeQuery(req);
    const filterQuery = applyFiltersAndSearch(req, scopeQuery);

    const rows = await Transaction.aggregate([
      {
        $match: {
          ...filterQuery,
          $or: [
            { customerId: { $ne: null } },
            { customerName: { $nin: ["", null] } },
          ],
        },
      },
      {
        $addFields: {
          effectiveClientKey: {
            $ifNull: [
              { $toString: "$customerId" },
              { $trim: { input: { $ifNull: ["$customerName", "Client"] } } },
            ],
          },
        },
      },
      {
        $group: {
          _id: "$effectiveClientKey",
          customerId: { $first: "$customerId" },
          rawCustomerName: { $first: "$customerName" },
          mobileNumber: { $first: "$mobileNumber" },
          totalTransactions: { $sum: 1 },
          totalAmount: {
            $sum: {
              $cond: [
                { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          totalReceived: {
            $sum: {
              $cond: [
                {
                  $and: [
                    {
                      $in: [
                        "$status",
                        [
                          "Completed",
                          "PAID",
                          "Partially Paid",
                          "completed",
                          "paid",
                        ],
                      ],
                    },
                    {
                      $in: [
                        "$transactionType",
                        [
                          "Payment Received",
                          "Quotation Payment",
                          "Invoice Payment",
                          "Advance Payment",
                        ],
                      ],
                    },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          totalAdvances: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $not: [{ $in: ["$status", ["Failed", "Cancelled"]] }] },
                    { $eq: ["$transactionType", "Advance Payment"] },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          pendingAmount: {
            $sum: {
              $cond: [
                {
                  $in: [
                    "$status",
                    ["Pending", "PENDING", "Partially Paid", "PARTIALLY_PAID"],
                  ],
                },
                {
                  $cond: [
                    { $gt: [{ $ifNull: ["$remainingBalance", 0] }, 0] },
                    { $ifNull: ["$remainingBalance", 0] },
                    { $ifNull: ["$amount", 0] },
                  ],
                },
                0,
              ],
            },
          },
          refundAmount: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ["$status", "Refunded"] },
                    {
                      $and: [
                        { $eq: ["$transactionType", "Refund"] },
                        { $in: ["$status", ["Completed", "Refunded"]] },
                      ],
                    },
                  ],
                },
                { $ifNull: ["$amount", 0] },
                0,
              ],
            },
          },
          lastTransactionDate: { $max: "$transactionDate" },
        },
      },
      {
        $lookup: {
          from: "clients",
          localField: "customerId",
          foreignField: "_id",
          as: "clientDoc",
        },
      },
      { $unwind: { path: "$clientDoc", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          clientKey: "$_id",
          customerId: "$customerId",
          clientName: {
            $ifNull: [
              "$clientDoc.name",
              { $ifNull: ["$rawCustomerName", "Client"] },
            ],
          },
          company: { $ifNull: ["$clientDoc.company", ""] },
          phone: {
            $ifNull: ["$clientDoc.phone", { $ifNull: ["$mobileNumber", ""] }],
          },
          email: { $ifNull: ["$clientDoc.email", ""] },
          totalTransactions: 1,
          totalAmount: 1,
          totalReceived: 1,
          totalAdvances: 1,
          pendingAmount: 1,
          refundAmount: 1,
          lastTransactionDate: 1,
        },
      },
      { $sort: { totalAmount: -1, totalTransactions: -1 } },
    ]);

    res.status(200).json({
      success: true,
      count: rows.length,
      data: rows,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/transactions/client-summary/:clientKey
 * Detailed payment profile, employee-wise breakdown, refunds, and date-wise history for a client
 */
exports.getClientPaymentDetails = async (req, res, next) => {
  try {
    const rawKey = decodeURIComponent(req.params.clientKey || "").trim();
    if (!rawKey) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid Client identifier." });
    }

    const isObjectId = mongoose.Types.ObjectId.isValid(rawKey);
    const scopeQuery = buildScopeQuery(req);
    const clientMatch = isObjectId
      ? { customerId: new mongoose.Types.ObjectId(rawKey) }
      : { customerName: rawKey };

    const baseFilter = applyFiltersAndSearch(req, {
      ...scopeQuery,
      ...clientMatch,
    });

    const Client = require("../models/Client");
    const [clientDoc, transactions] = await Promise.all([
      isObjectId
        ? Client.findById(rawKey).select("name company phone email city").lean()
        : Promise.resolve(null),
      Transaction.find(baseFilter)
        .populate("employeeId", "name employeeId")
        .populate("adminId", "name")
        .populate("projectId", "name")
        .sort({ transactionDate: -1, createdAt: -1 })
        .lean(),
    ]);

    const summary = {
      totalTransactions: transactions.length,
      totalAmount: 0,
      totalReceived: 0,
      totalAdvances: 0,
      pendingAmount: 0,
      refundAmount: 0,
    };
    const employeeMap = new Map();
    const refundHistory = [];

    for (const tx of transactions) {
      const amt = Number(tx.amount || 0);
      const isFailed = ["Failed", "Cancelled"].includes(tx.status);
      if (!isFailed) {
        summary.totalAmount += amt;
        if (tx.transactionType === "Advance Payment") {
          summary.totalAdvances += amt;
        }
        if (
          ["Completed", "PAID", "Partially Paid", "completed", "paid"].includes(
            tx.status,
          ) &&
          [
            "Payment Received",
            "Quotation Payment",
            "Invoice Payment",
            "Advance Payment",
          ].includes(tx.transactionType)
        ) {
          summary.totalReceived += amt;
        }
        if (
          ["Pending", "PENDING", "Partially Paid", "PARTIALLY_PAID"].includes(
            tx.status,
          )
        ) {
          summary.pendingAmount +=
            Number(tx.remainingBalance || 0) > 0
              ? Number(tx.remainingBalance)
              : amt;
        }
      }
      if (tx.status === "Refunded" || tx.transactionType === "Refund") {
        summary.refundAmount += amt;
        refundHistory.push(tx);
      }

      const empName =
        tx.employeeName ||
        (typeof tx.employeeId === "object" ? tx.employeeId?.name : "") ||
        tx.adminName ||
        (typeof tx.adminId === "object" ? tx.adminId?.name : "") ||
        "Admin / Direct";
      if (!employeeMap.has(empName)) {
        employeeMap.set(empName, {
          employeeName: empName,
          count: 0,
          totalAmount: 0,
        });
      }
      const eRow = employeeMap.get(empName);
      eRow.count += 1;
      if (!isFailed) eRow.totalAmount += amt;
    }

    res.status(200).json({
      success: true,
      client: clientDoc || {
        _id: isObjectId ? rawKey : null,
        name: transactions[0]?.customerName || rawKey,
        phone: transactions[0]?.mobileNumber || "",
      },
      summary,
      employeeBreakdown: Array.from(employeeMap.values()).sort(
        (a, b) => b.totalAmount - a.totalAmount,
      ),
      refundHistory,
      transactions,
    });
  } catch (error) {
    next(error);
  }
};
