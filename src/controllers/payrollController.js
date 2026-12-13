const mongoose = require('mongoose');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const Payroll = require('../models/Payroll');
const Setting = require('../models/Setting');
const {
  getPayrollConfig,
  calculateEmployeePayroll,
  generateAttendanceSignature,
  getEmployeeAdvanceSummary,
  computeAdvanceRecoveryForMonth,
  commitAdvanceRecoveriesForPayroll,
} = require('../services/payrollService');
const { sendPayslipEmail } = require('../services/emailService');
const { broadcastEntityChange } = require('../utils/socketSync');

/**
 * Format currency helper
 */
function formatINR(val) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(val || 0);
}

/**
 * GET /api/payroll/calculate
 * Query: ?month=YYYY-MM&recalculate=true
 * Live calculation engine: computes or refreshes payroll for the selected month
 */
exports.calculatePayroll = async (req, res, next) => {
  try {
    const { month, recalculate, authorizedAdjustment } = req.query;

    if (!month || !/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid month in YYYY-MM format (e.g. 2026-09).',
      });
    }

    const config = await getPayrollConfig();
    const isSuper =
      (req.user?.role || '').toUpperCase() === 'SUPER_ADMIN' ||
      (req.user?.email || '').toLowerCase() ===
        (process.env.SUPER_ADMIN_EMAIL || 'alterakitcheninteriorr@gmail.com').toLowerCase();

    // Query active & approved employees with configured salary (exclude SUPER_ADMIN & deleted/suspended)
    const query = {
      role: { $ne: 'SUPER_ADMIN' },
      isDeleted: { $ne: true },
      status: 'ACTIVE',
      $or: [
        { accessStatus: { $in: ['APPROVED', 'ACTIVE'] } },
        { accessStatus: { $exists: false } }
      ],
      $and: [
        {
          $or: [
            { salary: { $gt: 0 } },
            { 'salaryStructure.basic': { $gt: 0 } },
            { salaryStatus: { $in: ['ACTIVE', 'UPDATED'] } }
          ]
        }
      ]
    };
    if (req.user && req.user.role !== 'ADMIN' && req.user.role !== 'SUPER_ADMIN') {
      query._id = req.user._id;
    }
    const employees = await User.find(query).sort({ name: 1 });

    const results = [];

    for (const emp of employees) {
      // Check if a saved Payroll record exists
      let savedRecord = await Payroll.findOne({ userId: emp._id, month });

      // Protect PAID or finalized APPROVED payroll from accidental/unauthorized recalculation
      const isProtectedFinalized =
        savedRecord &&
        (savedRecord.status === 'PAID' ||
          (savedRecord.status === 'APPROVED' &&
            (recalculate !== 'true' ||
              (savedRecord.recoveryFinalized && !(isSuper && authorizedAdjustment === 'true')))));

      if (isProtectedFinalized) {
        // Check if attendance records changed after approval
        const [yearStr, monthStr] = month.split('-');
        const year = parseInt(yearStr, 10);
        const monthNum = parseInt(monthStr, 10);
        const totalDays = new Date(year, monthNum, 0).getDate();
        const curAtts = await Attendance.find({
          userId: emp._id,
          date: { $gte: `${month}-01`, $lte: `${month}-${String(totalDays).padStart(2, '0')}` },
          isDeleted: { $ne: true },
        }).lean();
        const curHash = generateAttendanceSignature(curAtts);

        const attendanceChangedAfterApproval =
          savedRecord.attendanceSnapshotHash && savedRecord.attendanceSnapshotHash !== curHash;

        const liveAdv = await getEmployeeAdvanceSummary(emp._id);
        const recordObj = savedRecord.toObject();
        recordObj.advanceSummary = {
          ...(recordObj.advanceSummary || {}),
          totalAdvanceReceived: liveAdv.totalAdvanceReceived,
          totalRecoverableAdvance: liveAdv.totalRecoverableAdvance,
          totalNonRecoverablePayment: liveAdv.totalNonRecoverablePayment,
          outstandingAdvanceBalanceAfter: liveAdv.outstandingBalance,
        };
        recordObj.employee = {
          _id: emp._id,
          name: emp.name,
          email: emp.email,
          employeeId: emp.employeeId,
          department: emp.department,
          designation: emp.designation,
          salary: emp.salary,
        };
        recordObj.attendanceChangedAfterApproval = attendanceChangedAfterApproval;
        results.push(recordObj);
        continue;
      }

      // Calculate fresh payroll metrics (preserving savedRecord override / recovery state)
      const calculated = await calculateEmployeePayroll(emp, month, config, savedRecord);

      if (!savedRecord) {
        savedRecord = new Payroll({
          ...calculated,
          status: 'CALCULATED',
          auditLog: [
            {
              action: 'PAYROLL_CALCULATED',
              performedBy: req.user._id,
              performedByName: req.user.name,
              timestamp: new Date(),
              details: `Initial calculation for ${month}: Net ${formatINR(calculated.netSalary)}`,
            },
          ],
        });
      } else {
        // Update unapproved record or authorized admin recalculation
        const prevNet = savedRecord.netSalary;
        savedRecord.salaryType = calculated.salaryType;
        savedRecord.perDaySalary = calculated.perDaySalary;
        savedRecord.attendanceSummary = calculated.attendanceSummary;
        savedRecord.earnings = calculated.earnings;
        savedRecord.deductions = calculated.deductions;
        savedRecord.netSalary = calculated.netSalary;
        savedRecord.advanceSummary = calculated.advanceSummary;
        savedRecord.proRata = calculated.proRata;
        savedRecord.attendanceSnapshotHash = calculated.attendanceSnapshotHash;

        if (recalculate === 'true' && savedRecord.status === 'APPROVED' && !savedRecord.recoveryFinalized) {
          savedRecord.status = 'CALCULATED';
        }

        savedRecord.auditLog.push({
          action: 'PAYROLL_RECALCULATED',
          performedBy: req.user._id,
          performedByName: req.user.name,
          timestamp: new Date(),
          details: `Recalculated for ${month}. Previous Net: ${formatINR(prevNet)} -> New Net: ${formatINR(calculated.netSalary)}`,
          previousValue: prevNet,
          newValue: calculated.netSalary,
        });
      }

      await savedRecord.save();

      const recordObj = savedRecord.toObject();
      recordObj.employee = {
        _id: emp._id,
        name: emp.name,
        email: emp.email,
        employeeId: emp.employeeId,
        department: emp.department,
        designation: emp.designation,
        salary: emp.salary,
      };
      recordObj.attendanceChangedAfterApproval = false;
      results.push(recordObj);
    }

    // Preserve historical APPROVED / PAID payroll records for deleted/suspended/inactive employees
    if (req.user && ['ADMIN', 'SUPER_ADMIN'].includes((req.user.role || '').toUpperCase())) {
      const includedUserIds = results.map((r) => r.userId?._id || r.userId).filter(Boolean);
      const historicalPayrolls = await Payroll.find({
        month,
        status: { $in: ['APPROVED', 'PAID'] },
        userId: { $nin: includedUserIds },
      }).populate('userId', 'name email employeeId department designation salary status isDeleted');

      for (const hp of historicalPayrolls) {
        const recordObj = hp.toObject();
        const empDoc = hp.userId;
        recordObj.employee = empDoc
          ? {
              _id: empDoc._id,
              name: empDoc.name,
              email: empDoc.email,
              employeeId: empDoc.employeeId,
              department: empDoc.department,
              designation: empDoc.designation,
              salary: empDoc.salary,
              status: empDoc.status,
              isDeleted: empDoc.isDeleted,
            }
          : null;
        recordObj.userId = empDoc?._id || hp.userId;
        recordObj.isHistoricalInactive = true;
        recordObj.attendanceChangedAfterApproval = false;
        results.push(recordObj);
      }
    }

    // Summary KPIs
    const totalEmployees = results.length;
    const totalGrossSalary = results.reduce((acc, r) => acc + (r.earnings?.grossSalary || 0), 0);
    const totalDeductions = results.reduce((acc, r) => acc + (r.deductions?.totalDeductions || 0), 0);
    const totalNetSalary = results.reduce((acc, r) => acc + (r.netSalary || 0), 0);

    const statusCounts = {
      draft: results.filter(r => r.status === 'DRAFT').length,
      calculated: results.filter(r => r.status === 'CALCULATED').length,
      approved: results.filter(r => r.status === 'APPROVED').length,
      paid: results.filter(r => r.status === 'PAID').length,
    };

    res.status(200).json({
      success: true,
      month,
      summary: {
        totalEmployees,
        totalGrossSalary,
        totalDeductions,
        totalNetSalary,
        statusCounts,
      },
      payroll: results,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/payroll/employee/:id
 * Detailed salary breakdown for an employee
 */
exports.getEmployeeSalaryDetail = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { month } = req.query;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid employee ID.' });
    }

    // Authorization: Employee can only see their own salary
    const isAdminRole = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN' ||
      req.user.email === (process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com").toLowerCase();
    if (!isAdminRole && req.user._id.toString() !== id) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: You are not authorized to view this salary breakdown.',
      });
    }

    const employee = await User.findById(id).select('-password');
    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }

    const selectedMonth = month || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

    let payrollRecord = await Payroll.findOne({ userId: id, month: selectedMonth });

    // If not found, compute live only for active non-deleted users; never auto-create new draft payroll for deleted/inactive users
    if (!payrollRecord) {
      if (employee.isDeleted || employee.status === 'DELETED' || employee.status === 'SUSPENDED' || employee.status === 'INACTIVE') {
        const advanceLedger = await getEmployeeAdvanceSummary(id);
        return res.status(200).json({
          success: true,
          month: selectedMonth,
          employee,
          payroll: null,
          advanceLedger,
          message: 'No saved payroll record for this inactive/deleted employee in the selected month.',
        });
      }
      const config = await getPayrollConfig();
      const calculated = await calculateEmployeePayroll(employee, selectedMonth, config);
      payrollRecord = await Payroll.create({
        ...calculated,
        status: 'CALCULATED',
      });
    } else if (!['APPROVED', 'PAID'].includes(payrollRecord.status)) {
      const config = await getPayrollConfig();
      const calculated = await calculateEmployeePayroll(employee, selectedMonth, config, payrollRecord);
      payrollRecord.perDaySalary = calculated.perDaySalary;
      payrollRecord.attendanceSummary = calculated.attendanceSummary;
      payrollRecord.earnings = calculated.earnings;
      payrollRecord.deductions = calculated.deductions;
      payrollRecord.netSalary = calculated.netSalary;
      payrollRecord.advanceSummary = calculated.advanceSummary;
      payrollRecord.attendanceSnapshotHash = calculated.attendanceSnapshotHash;
      await payrollRecord.save();
    }

    const advanceLedger = await getEmployeeAdvanceSummary(id);

    res.status(200).json({
      success: true,
      month: selectedMonth,
      employee,
      payroll: payrollRecord,
      advanceLedger: {
        totalAdvanceReceived: advanceLedger.totalAdvanceReceived,
        totalRecoverableAdvance: advanceLedger.totalRecoverableAdvance,
        totalNonRecoverablePayment: advanceLedger.totalNonRecoverablePayment,
        totalRecovered: advanceLedger.totalRecovered,
        outstandingBalance: advanceLedger.outstandingBalance,
        transactions: advanceLedger.transactions.slice().reverse(),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/payroll/my-summary?month=YYYY-MM
 * Employee App endpoint: returns logged-in employee's complete salary breakdown,
 * advance ledger, and recent monthly history (strictly scoped to req.user._id).
 */
exports.getMySalarySummary = async (req, res, next) => {
  try {
    const selectedMonth =
      req.query.month && /^\d{4}-\d{2}$/.test(req.query.month)
        ? req.query.month
        : `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

    const employee = await User.findById(req.user._id).select('-password').lean();
    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }

    let payrollRecord = await Payroll.findOne({ userId: req.user._id, month: selectedMonth });
    if (!payrollRecord) {
      const config = await getPayrollConfig();
      const calculated = await calculateEmployeePayroll(employee, selectedMonth, config);
      payrollRecord = await Payroll.create({
        ...calculated,
        status: 'CALCULATED',
      });
    } else if (!['APPROVED', 'PAID'].includes(payrollRecord.status)) {
      const config = await getPayrollConfig();
      const calculated = await calculateEmployeePayroll(employee, selectedMonth, config, payrollRecord);
      payrollRecord.perDaySalary = calculated.perDaySalary;
      payrollRecord.attendanceSummary = calculated.attendanceSummary;
      payrollRecord.earnings = calculated.earnings;
      payrollRecord.deductions = calculated.deductions;
      payrollRecord.netSalary = calculated.netSalary;
      payrollRecord.advanceSummary = calculated.advanceSummary;
      payrollRecord.attendanceSnapshotHash = calculated.attendanceSnapshotHash;
      await payrollRecord.save();
    }

    const advanceLedger = await getEmployeeAdvanceSummary(req.user._id);
    const recentPayrolls = await Payroll.find({ userId: req.user._id })
      .sort({ month: -1 })
      .limit(12)
      .lean();

    const perDay = payrollRecord.perDaySalary || 0;
    const absentDays = payrollRecord.attendanceSummary?.absentDays || 0;
    const absentDeduction = Math.round(absentDays * perDay);

    res.status(200).json({
      success: true,
      month: selectedMonth,
      employee,
      payroll: {
        ...payrollRecord.toObject(),
        absentDeduction,
      },
      advanceSummary: {
        totalAdvanceReceived: advanceLedger.totalAdvanceReceived,
        totalRecoverableAdvance: advanceLedger.totalRecoverableAdvance,
        totalNonRecoverablePayment: advanceLedger.totalNonRecoverablePayment,
        totalRecovered: advanceLedger.totalRecovered,
        outstandingBalance: advanceLedger.outstandingBalance,
        advanceRecoveredThisMonth: payrollRecord.deductions?.advance || 0,
        transactions: advanceLedger.transactions.slice().reverse(),
      },
      recentPayrolls,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/payroll/approve
 * Approve payroll for a month (locks historical record)
 */
exports.approvePayroll = async (req, res, next) => {
  try {
    const { month, employeeIds } = req.body;

    if (!month) {
      return res.status(400).json({ success: false, message: 'Month is required.' });
    }

    const filter = { month };
    if (Array.isArray(employeeIds) && employeeIds.length > 0) {
      filter.userId = { $in: employeeIds };
    }

    const records = await Payroll.find(filter);

    for (const record of records) {
      // Idempotently commit recoverable advances once on approval (prevents duplicate deductions)
      if (!record.recoveryFinalized) {
        await commitAdvanceRecoveriesForPayroll(record, req.user);
      }
      record.status = 'APPROVED';
      record.approvedBy = req.user._id;
      record.approvedAt = new Date();
      record.auditLog.push({
        action: 'PAYROLL_APPROVED',
        performedBy: req.user._id,
        performedByName: req.user.name,
        timestamp: new Date(),
        details: `Approved & finalized payroll for ${month} by ${req.user.name}. Advance recovered: ${formatINR(record.deductions?.advance || 0)}`,
      });
      await record.save();
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('payroll_approved', {
        month,
        approvedBy: req.user.name,
        count: records.length,
      });
      records.forEach((r) => {
        if ((r.deductions?.advance || 0) > 0) {
          io.emit('advance_updated', {
            employeeId: r.userId?.toString(),
            month,
            recoveredAmount: r.deductions?.advance || 0,
          });
        }
      });
    }

    res.status(200).json({
      success: true,
      message: `Successfully approved payroll for ${records.length} employee(s).`,
      count: records.length,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/payroll/pay
 * Mark salary as paid with payment details
 */
exports.markPayrollPaid = async (req, res, next) => {
  try {
    const { payrollId, paymentMethod = 'BANK_TRANSFER', transactionId, paidAmount, paymentDate } = req.body;

    if (!payrollId || !mongoose.Types.ObjectId.isValid(payrollId)) {
      return res.status(400).json({ success: false, message: 'Valid payrollId is required.' });
    }

    const payroll = await Payroll.findById(payrollId).populate('userId', 'name email employeeId');
    if (!payroll) {
      return res.status(404).json({ success: false, message: 'Payroll record not found.' });
    }

    // Idempotently finalize advance recoveries if admin paid directly without separate approve call
    if (!payroll.recoveryFinalized) {
      await commitAdvanceRecoveriesForPayroll(payroll, req.user);
    }

    const amount = paidAmount !== undefined ? Number(paidAmount) : payroll.netSalary;

    payroll.status = 'PAID';
    payroll.payment = {
      paidAmount: amount,
      paymentDate: paymentDate ? new Date(paymentDate) : new Date(),
      paymentMethod,
      transactionId: transactionId || `TXN-${Date.now()}`,
      paymentStatus: 'PAID',
    };
    payroll.paidBy = req.user._id;

    payroll.auditLog.push({
      action: 'SALARY_PAID',
      performedBy: req.user._id,
      performedByName: req.user.name,
      timestamp: new Date(),
      details: `Paid ${formatINR(amount)} via ${paymentMethod}. Ref: ${payroll.payment.transactionId}`,
      newValue: payroll.payment,
    });

    await payroll.save();

    const io = req.app.get('io');
    if (io) {
      io.emit('salary_paid', {
        payrollId: payroll._id,
        employeeId: payroll.userId?._id?.toString() || payroll.userId?.toString(),
        employeeName: payroll.userId?.name,
        month: payroll.month,
        amount,
        paymentMethod,
      });
      io.emit('advance_updated', {
        employeeId: payroll.userId?._id?.toString() || payroll.userId?.toString(),
        month: payroll.month,
        recoveredAmount: payroll.deductions?.advance || 0,
      });
    }

    res.status(200).json({
      success: true,
      message: `Salary marked as paid for ${payroll.userId?.name || 'Employee'}.`,
      payroll,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/payroll/send-payslip
 * Send payslip PDF via email
 */
exports.sendPayslip = async (req, res, next) => {
  try {
    const { payrollId, recipientEmail, subject, message, pdfBase64 } = req.body;

    if (!payrollId || !mongoose.Types.ObjectId.isValid(payrollId)) {
      return res.status(400).json({ success: false, message: 'Valid payrollId is required.' });
    }

    const payroll = await Payroll.findById(payrollId).populate('userId', 'name email employeeId department designation');
    if (!payroll) {
      return res.status(404).json({ success: false, message: 'Payroll record not found.' });
    }

    // Permission check
    const userRole = (req.user?.role || '').toUpperCase();
    const isAdminUser = ['ADMIN', 'SUPER_ADMIN'].includes(userRole) || req.user?.employeeId === 'EMP001';
    if (!isAdminUser && req.user._id.toString() !== payroll.userId?._id?.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorized to send this payslip.' });
    }

    const targetEmail = recipientEmail || payroll.userId?.email;
    if (!targetEmail) {
      return res.status(400).json({ success: false, message: 'Recipient email address is required.' });
    }

    if (!pdfBase64) {
      return res.status(400).json({ success: false, message: 'Payslip PDF data is required.' });
    }

    const filename = `Payslip_${payroll.userId?.name?.replace(/\s+/g, '_')}_${payroll.month}.pdf`;

    const emailResult = await sendPayslipEmail({
      to: targetEmail,
      employeeName: payroll.userId?.name || 'Employee',
      employeeId: payroll.userId?.employeeId || '—',
      month: payroll.month,
      netSalary: payroll.netSalary,
      customMessage: message,
      attachments: [
        {
          filename,
          content: pdfBase64,
          encoding: 'base64',
          contentType: 'application/pdf',
        },
      ],
    });

    payroll.auditLog.push({
      action: 'PAYSLIP_SENT',
      performedBy: req.user._id,
      performedByName: req.user.name,
      timestamp: new Date(),
      details: `Payslip for ${payroll.month} dispatched to ${targetEmail}`,
    });
    await payroll.save();

    res.status(200).json({
      success: true,
      message: `Payslip successfully sent to ${targetEmail}.`,
      previewUrl: emailResult.previewUrl,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/payroll/config
 */
exports.getPayrollConfigHandler = async (req, res, next) => {
  try {
    const config = await getPayrollConfig();
    res.status(200).json({ success: true, data: config });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/payroll/config
 * Update payroll rules & holidays (Admin only)
 */
exports.updatePayrollConfigHandler = async (req, res, next) => {
  try {
    const {
      standardWorkingHours,
      workingDaysPerWeek,
      weekOffDays,
      holidays,
      calculationMethod,
      defaultOvertimeRatePerHour,
      halfDaySalaryRatio,
      deductionRules,
    } = req.body;

    const currentConfig = await getPayrollConfig();

    const updatedValue = {
      ...currentConfig,
      ...(standardWorkingHours !== undefined ? { standardWorkingHours: Number(standardWorkingHours) } : {}),
      ...(workingDaysPerWeek !== undefined ? { workingDaysPerWeek: Number(workingDaysPerWeek) } : {}),
      ...(weekOffDays !== undefined ? { weekOffDays } : {}),
      ...(holidays !== undefined ? { holidays } : {}),
      ...(calculationMethod !== undefined ? { calculationMethod } : {}),
      ...(defaultOvertimeRatePerHour !== undefined ? { defaultOvertimeRatePerHour: Number(defaultOvertimeRatePerHour) } : {}),
      ...(halfDaySalaryRatio !== undefined ? { halfDaySalaryRatio: Number(halfDaySalaryRatio) } : {}),
      ...(deductionRules !== undefined ? { deductionRules: { ...currentConfig.deductionRules, ...deductionRules } } : {}),
    };

    const setting = await Setting.findOneAndUpdate(
      { key: 'PAYROLL_CONFIG' },
      { value: updatedValue, description: 'Payroll calculation rules, holidays, and statutory deductions' },
      { new: true, upsert: true }
    );

    res.status(200).json({
      success: true,
      message: 'Payroll configuration updated successfully.',
      data: setting.value,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/payroll/salaries
 * Retrieve all employee salary structures
 */
exports.getAllSalaries = async (req, res, next) => {
  try {
    const employees = await User.find(
      { status: { $ne: 'DELETED' } },
      'name email employeeId department designation salary salaryType salaryStructure status salaryStatus createdAt'
    ).sort({ name: 1 });

    res.status(200).json({
      success: true,
      employees,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/payroll/employee-salary/:id
 * Update individual employee salary and structure (Admin only)
 */
exports.updateEmployeeSalaryStructure = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { salary, salaryType, salaryStructure } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid employee ID.' });
    }

    const employee = await User.findById(id);
    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }

    const previousSnapshot = {
      salary: employee.salary,
      salaryType: employee.salaryType,
      salaryStructure: employee.salaryStructure ? { ...employee.salaryStructure.toObject?.() || employee.salaryStructure } : {},
    };

    if (salaryType !== undefined) employee.salaryType = salaryType;

    // Merge salaryStructure fields
    const currentStruct = employee.salaryStructure ? (employee.salaryStructure.toObject?.() || employee.salaryStructure) : {};
    const updatedStruct = {
      ...currentStruct,
      ...(salaryStructure || {}),
    };

    // Calculate components
    const basic = Number(updatedStruct.basic || 0);
    const hra = Number(updatedStruct.hra || 0);
    const allowances = Number(updatedStruct.allowances || 0);
    const bonus = Number(updatedStruct.bonus || 0);
    const overtimeRate = Number(updatedStruct.overtimeRate || 200);
    const otherEarnings = Number(updatedStruct.otherEarnings || 0);

    const pfDeduction = Number(updatedStruct.pfDeduction || 0);
    const esiDeduction = Number(updatedStruct.esiDeduction || 0);
    const profTax = Number(updatedStruct.profTax || 0);
    const tds = Number(updatedStruct.tds || 0);
    const advance = Number(updatedStruct.advance || 0);
    const otherDeductions = Number(updatedStruct.otherDeductions || 0);

    const grossEarnings = basic + hra + allowances + bonus + otherEarnings;
    const totalDeductions = pfDeduction + esiDeduction + profTax + tds + advance + otherDeductions;
    const netSalary = Math.max(0, grossEarnings - totalDeductions);

    const monthlyWorkingDays = Math.max(1, Number(updatedStruct.monthlyWorkingDays || 30));
    const workingHoursPerDay = Math.max(1, Number(req.body.workingHours || employee.workingHours || 8));
    if (req.body.workingHours !== undefined) employee.workingHours = workingHoursPerDay;
    const overtimeMultiplier = [1, 1.5, 2].includes(Number(updatedStruct.overtimeMultiplier))
      ? Number(updatedStruct.overtimeMultiplier)
      : 1.5;
    const baseMonthly =
      salary !== undefined && (!salaryStructure || Object.keys(salaryStructure).length === 0)
        ? Number(salary)
        : netSalary > 0
          ? netSalary
          : Number(employee.salary || 0);
    const computedDailyRate = Math.round((baseMonthly / monthlyWorkingDays) * 100) / 100;
    const computedHourlyRate = Math.round((computedDailyRate / workingHoursPerDay) * 100) / 100;

    // If salary was explicitly passed and no detailed structure given, respect it; otherwise use calculated netSalary
    if (salary !== undefined && (!salaryStructure || Object.keys(salaryStructure).length === 0)) {
      employee.salary = Number(salary);
    } else {
      employee.salary = netSalary;
    }

    const effDate = updatedStruct.effectiveDate ? new Date(updatedStruct.effectiveDate) : new Date();

    employee.salaryStructure = {
      basic,
      hra,
      allowances,
      bonus,
      overtimeRate: Number(updatedStruct.overtimeRate || Math.round(computedHourlyRate * overtimeMultiplier) || 200),
      monthlyWorkingDays,
      dailyRate: computedDailyRate,
      hourlyRate: computedHourlyRate,
      shiftStartTime: String(updatedStruct.shiftStartTime || '09:00'),
      shiftEndTime: String(updatedStruct.shiftEndTime || '18:00'),
      overtimeEligible: updatedStruct.overtimeEligible !== false,
      overtimeMultiplier,
      otherEarnings,
      pfDeduction,
      esiDeduction,
      profTax,
      tds,
      advance,
      otherDeductions,
      effectiveDate: effDate,
    };
    if (!Array.isArray(employee.salaryHistory)) employee.salaryHistory = [];
    employee.salaryHistory.push({
      salary: employee.salary,
      salaryType: employee.salaryType || 'MONTHLY',
      monthlyWorkingDays,
      dailyRate: computedDailyRate,
      hourlyRate: computedHourlyRate,
      overtimeMultiplier,
      effectiveDate: effDate,
      updatedBy: req.user?._id,
      updatedByName: req.user?.name || 'Admin',
      updatedAt: new Date(),
      notes: String(req.body.notes || 'Salary structure updated'),
    });
    employee.salaryStatus = 'ACTIVE';

    await employee.save();

    // Log to central AuditLog
    try {
      const AuditLog = require('../models/AuditLog');
      await AuditLog.create({
        userId: req.user?._id,
        userName: req.user?.name || 'Administrator',
        userRole: req.user?.role || 'ADMIN',
        action: 'SALARY_STRUCTURE_UPDATED',
        description: `Updated salary structure for employee ${employee.name} (${employee.employeeId || id}) - Net: ₹${employee.salary}`,
        oldValue: previousSnapshot,
        newValue: {
          salary: employee.salary,
          salaryType: employee.salaryType,
          salaryStructure: employee.salaryStructure,
        },
      });
    } catch (auditErr) {
      console.warn('AuditLog error in updateEmployeeSalaryStructure:', auditErr.message);
    }

    broadcastEntityChange(req, 'salary', 'update', {
      employeeId: employee._id,
      name: employee.name,
      salary: employee.salary,
      salaryStructure: employee.salaryStructure,
    });
    const io = req.app?.get ? req.app.get('io') : null;
    if (io) {
      io.emit('employee_updated', { type: 'SALARY_UPDATED', employeeId: employee._id, salary: employee.salary });
      io.emit('dashboard_updated', { type: 'EMPLOYEE_SALARY_UPDATED' });
    }

    res.status(200).json({
      success: true,
      message: `Salary structure updated for ${employee.name}.`,
      employee: {
        _id: employee._id,
        name: employee.name,
        employeeId: employee.employeeId,
        salary: employee.salary,
        salaryType: employee.salaryType,
        salaryStructure: employee.salaryStructure,
        salaryStatus: employee.salaryStatus,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/payroll/employee-salary/:id
 * Reset / Clear individual employee salary structure (Admin only)
 */
exports.deleteEmployeeSalaryStructure = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid employee ID.' });
    }

    const employee = await User.findById(id);
    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }

    const previousSnapshot = {
      salary: employee.salary,
      salaryType: employee.salaryType,
      salaryStructure: employee.salaryStructure ? { ...employee.salaryStructure.toObject?.() || employee.salaryStructure } : {},
    };

    employee.salary = 0;
    employee.salaryStatus = 'NOT_SET';
    employee.salaryStructure = {
      basic: 0,
      hra: 0,
      allowances: 0,
      bonus: 0,
      overtimeRate: 200,
      otherEarnings: 0,
      pfDeduction: 0,
      esiDeduction: 0,
      profTax: 0,
      tds: 0,
      advance: 0,
      otherDeductions: 0,
      effectiveDate: new Date(),
    };

    await employee.save();

    // Log to central AuditLog
    try {
      const AuditLog = require('../models/AuditLog');
      await AuditLog.create({
        userId: req.user?._id,
        userName: req.user?.name || 'Administrator',
        userRole: req.user?.role || 'ADMIN',
        action: 'SALARY_STRUCTURE_RESET',
        description: `Reset salary structure to zero for employee ${employee.name} (${employee.employeeId || id})`,
        oldValue: previousSnapshot,
      });
    } catch (auditErr) {
      console.warn('AuditLog error in deleteEmployeeSalaryStructure:', auditErr.message);
    }

    broadcastEntityChange(req, 'salary', 'delete', { employeeId: employee._id });
    const io = req.app?.get ? req.app.get('io') : null;
    if (io) {
      io.emit('employee_updated', { type: 'SALARY_RESET', employeeId: employee._id, salary: 0 });
      io.emit('dashboard_updated', { type: 'EMPLOYEE_SALARY_UPDATED' });
    }

    res.status(200).json({
      success: true,
      message: `Salary structure reset for ${employee.name}.`,
      employee: {
        _id: employee._id,
        name: employee.name,
        salary: 0,
        salaryStatus: 'NOT_SET',
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/payroll/:id
 * Edit monthly payroll record (Admin only)
 */
exports.updatePayrollRecord = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid payroll ID.' });
    }

    const payroll = await Payroll.findById(id).populate('userId', 'name email employeeId department');
    if (!payroll) {
      return res.status(404).json({ success: false, message: 'Payroll record not found.' });
    }

    // Protect finalized (APPROVED with committed recovery or PAID) payroll from unauthorized edits
    const isFinalized = payroll.status === 'PAID' || (payroll.status === 'APPROVED' && payroll.recoveryFinalized);
    const isSuper =
      (req.user?.role || '').toUpperCase() === 'SUPER_ADMIN' ||
      (req.user?.email || '').toLowerCase() ===
        (process.env.SUPER_ADMIN_EMAIL || 'alterakitcheninteriorr@gmail.com').toLowerCase();

    if (isFinalized && !(isSuper && req.body.authorizedAdjustment === true)) {
      return res.status(403).json({
        success: false,
        isProtected: true,
        message: `Finalized payroll (${payroll.status}) is locked against unauthorized edits. Super Admin authorized adjustment is required.`,
      });
    }

    const previousSnapshot = {
      status: payroll.status,
      earnings: { ...payroll.earnings.toObject?.() || payroll.earnings },
      deductions: { ...payroll.deductions.toObject?.() || payroll.deductions },
      netSalary: payroll.netSalary,
      payment: { ...payroll.payment.toObject?.() || payroll.payment },
    };

    const {
      status,
      earnings,
      deductions,
      payment,
      attendanceSummary,
      advanceOverrideAmount,
      notes,
    } = req.body;

    // Merge earnings
    if (earnings) {
      payroll.earnings = {
        ...payroll.earnings.toObject(),
        ...earnings,
      };
    }

    // Merge deductions
    if (deductions) {
      payroll.deductions = {
        ...payroll.deductions.toObject(),
        ...deductions,
      };
    }

    // If admin explicitly set advance recovery override on an unfinalized payroll, clamp & recompute FIFO allocations
    if (advanceOverrideAmount !== undefined && !payroll.recoveryFinalized) {
      const empId = payroll.userId?._id || payroll.userId;
      payroll.advanceOverrideAmount =
        advanceOverrideAmount === null || advanceOverrideAmount === ''
          ? null
          : Math.max(0, Number(advanceOverrideAmount) || 0);
      const recomputed = await computeAdvanceRecoveryForMonth(
        { _id: empId },
        payroll.month,
        payroll
      );
      payroll.deductions.advance = recomputed.advanceDeduction;
      payroll.advanceSummary = recomputed.advanceSummary;
    }

    // Merge attendanceSummary
    if (attendanceSummary) {
      payroll.attendanceSummary = {
        ...payroll.attendanceSummary.toObject(),
        ...attendanceSummary,
      };
    }

    // Auto-recalculate gross, totalDeductions, and netSalary
    const earn = payroll.earnings;
    const grossSalary =
      Number(earn.basic || 0) +
      Number(earn.hra || 0) +
      Number(earn.allowances || 0) +
      Number(earn.bonus || 0) +
      Number(earn.overtimeAmount || 0) +
      Number(earn.otherEarnings || 0);
    payroll.earnings.grossSalary = grossSalary;

    const ded = payroll.deductions;
    const totalDeductions =
      Number(ded.unpaidLeaveDeduction || 0) +
      Number(ded.halfDayDeduction || 0) +
      Number(ded.pf || 0) +
      Number(ded.esi || 0) +
      Number(ded.profTax || 0) +
      Number(ded.tds || 0) +
      Number(ded.advance || 0) +
      Number(ded.otherDeductions || 0);
    payroll.deductions.totalDeductions = totalDeductions;

    payroll.netSalary = Math.max(0, grossSalary - totalDeductions);

    // Update status if passed
    if (status) {
      payroll.status = status;
    }

    // Update payment details if provided
    if (payment) {
      payroll.payment = {
        ...payroll.payment.toObject(),
        ...payment,
      };
      if (payment.paymentStatus === 'PAID') {
        payroll.status = 'PAID';
        if (!payroll.payment.paymentDate) payroll.payment.paymentDate = new Date();
        if (!payroll.payment.paidAmount) payroll.payment.paidAmount = payroll.netSalary;
        payroll.paidBy = req.user?._id;
      }
    }

    // Add entry to payroll.auditLog
    payroll.auditLog.push({
      action: 'PAYROLL_MANUAL_UPDATE',
      performedBy: req.user?._id,
      performedByName: req.user?.name || 'Administrator',
      timestamp: new Date(),
      details: notes || 'Payroll record modified by administrator',
      previousValue: previousSnapshot,
      newValue: {
        status: payroll.status,
        netSalary: payroll.netSalary,
        earnings: payroll.earnings,
        deductions: payroll.deductions,
      },
    });

    await payroll.save();

    // Log to central AuditLog
    try {
      const AuditLog = require('../models/AuditLog');
      await AuditLog.create({
        userId: req.user?._id,
        userName: req.user?.name || 'Administrator',
        userRole: req.user?.role || 'ADMIN',
        action: 'PAYROLL_RECORD_UPDATED',
        description: `Updated payroll for ${payroll.userId?.name || 'Employee'} (${payroll.month}) - Net: ₹${payroll.netSalary}`,
        oldValue: previousSnapshot,
        newValue: {
          status: payroll.status,
          netSalary: payroll.netSalary,
          grossSalary: payroll.earnings.grossSalary,
          totalDeductions: payroll.deductions.totalDeductions,
        },
      });
    } catch (auditErr) {
      console.warn('AuditLog error in updatePayrollRecord:', auditErr.message);
    }

    broadcastEntityChange(req, 'payroll', 'update', payroll);

    res.status(200).json({
      success: true,
      message: `Payroll record for ${payroll.userId?.name || 'Employee'} updated successfully.`,
      payroll,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/payroll/:id
 * Delete payroll record (Controlled deletion & reversal)
 */
exports.deletePayrollRecord = async (req, res, next) => {
  try {
    const { id } = req.params;
    const isReversal = req.body?.isReversal || req.query?.isReversal === 'true';

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid payroll ID.' });
    }

    const payroll = await Payroll.findById(id).populate('userId', 'name email employeeId');
    if (!payroll) {
      return res.status(404).json({ success: false, message: 'Payroll record not found.' });
    }

    const employeeName = payroll.userId?.name || 'Employee';

    // Do not allow normal deletion of PAID payroll records
    if (payroll.status === 'PAID' && !isReversal) {
      return res.status(400).json({
        success: false,
        isPaidRecord: true,
        message: `Cannot delete a PAID payroll record for ${employeeName} (Month: ${payroll.month}, Paid: ₹${payroll.netSalary}). Please use the controlled Payroll Reversal process.`,
      });
    }

    const previousSnapshot = {
      employeeName,
      month: payroll.month,
      status: payroll.status,
      netSalary: payroll.netSalary,
      payment: payroll.payment,
    };

    await Payroll.findByIdAndDelete(id);

    // Log to central AuditLog
    try {
      const AuditLog = require('../models/AuditLog');
      await AuditLog.create({
        userId: req.user?._id,
        userName: req.user?.name || 'Administrator',
        userRole: req.user?.role || 'ADMIN',
        action: isReversal ? 'PAYROLL_RECORD_REVERSED' : 'PAYROLL_RECORD_DELETED',
        description: `${isReversal ? 'Reversed and removed' : 'Deleted'} payroll record for ${employeeName} (${payroll.month})`,
        oldValue: previousSnapshot,
      });
    } catch (auditErr) {
      console.warn('AuditLog error in deletePayrollRecord:', auditErr.message);
    }

    broadcastEntityChange(req, 'payroll', 'delete', { id, isReversal });

    res.status(200).json({
      success: true,
      message: `Payroll record for ${employeeName} (${payroll.month}) ${isReversal ? 'reversed and deleted' : 'deleted'} successfully.`,
    });
  } catch (error) {
    next(error);
  }
};

// ── OVERTIME MANAGEMENT & APPROVAL ──────────────────────────────────────────

exports.getOvertimeRecords = async (req, res, next) => {
  try {
    const Overtime = require('../models/Overtime');
    const { month, status, userId } = req.query;
    const isAdminUser = ['ADMIN', 'SUPER_ADMIN'].includes((req.user?.role || '').toUpperCase()) || req.user?.employeeId === 'EMP001';
    const filter = {};

    if (!isAdminUser) {
      filter.userId = req.user._id;
    } else if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      filter.userId = userId;
    }
    if (status && status !== 'ALL') {
      filter.status = String(status).toUpperCase();
    }
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      filter.date = { $gte: `${month}-01`, $lte: `${month}-31` };
    }

    const records = await Overtime.find(filter)
      .populate('userId', 'name employeeId salary workingHours salaryStructure')
      .sort({ date: -1, createdAt: -1 });

    res.status(200).json({ success: true, count: records.length, data: records });
  } catch (error) {
    next(error);
  }
};

exports.submitOvertimeRequest = async (req, res, next) => {
  try {
    const Overtime = require('../models/Overtime');
    const isAdminUser = ['ADMIN', 'SUPER_ADMIN'].includes((req.user?.role || '').toUpperCase()) || req.user?.employeeId === 'EMP001';
    const targetUserId = isAdminUser && req.body.userId && mongoose.Types.ObjectId.isValid(req.body.userId)
      ? req.body.userId
      : req.user._id;

    const { date, hours, multiplier, reason, autoApprove } = req.body;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
      return res.status(400).json({ success: false, message: 'Valid date (YYYY-MM-DD) is required.' });
    }
    const otHours = Number(hours);
    if (!hours || isNaN(otHours) || otHours <= 0) {
      return res.status(400).json({ success: false, message: 'Valid overtime hours (> 0) required.' });
    }

    const existing = await Overtime.findOne({ userId: targetUserId, date: String(date) });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `Duplicate overtime claim prevented for ${date} (current status: ${existing.status}).`,
      });
    }

    const emp = await User.findById(targetUserId).select('name employeeId salary workingHours salaryStructure').lean();
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found.' });

    const struct = emp.salaryStructure || {};
    const workingDays = Number(struct.monthlyWorkingDays || 30);
    const dailyHours = Number(emp.workingHours || 8);
    const hourlyRate = Number(struct.hourlyRate) > 0
      ? Number(struct.hourlyRate)
      : Math.round(((Number(emp.salary || 0) / workingDays) / dailyHours) * 100) / 100;
    const mult = [1, 1.5, 2].includes(Number(multiplier))
      ? Number(multiplier)
      : Number(struct.overtimeMultiplier || 1.5);
    const amount = Math.round(otHours * hourlyRate * mult);

    const shouldApprove = isAdminUser && autoApprove !== false;
    const doc = await Overtime.create({
      userId: emp._id,
      employeeName: emp.name,
      employeeIdCode: emp.employeeId || '',
      date: String(date),
      shiftEndTime: struct.shiftEndTime || '18:00',
      hours: Math.round(otHours * 10) / 10,
      hourlyRate,
      multiplier: mult,
      amount,
      status: shouldApprove ? 'APPROVED' : 'PENDING',
      reason: String(reason || '').trim(),
      isManualAdjustment: isAdminUser,
      ...(shouldApprove ? { approvedBy: req.user._id, approvedByName: req.user.name, approvedAt: new Date() } : {}),
    });

    res.status(201).json({ success: true, message: 'Overtime record saved.', data: doc });
  } catch (error) {
    next(error);
  }
};

exports.reviewOvertimeRequest = async (req, res, next) => {
  try {
    const Overtime = require('../models/Overtime');
    const doc = await Overtime.findById(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: 'Overtime record not found.' });

    const { status, hours, multiplier, rejectionReason } = req.body;
    if (hours !== undefined && !isNaN(Number(hours)) && Number(hours) >= 0) {
      doc.hours = Math.round(Number(hours) * 10) / 10;
    }
    if (multiplier !== undefined && [1, 1.5, 2].includes(Number(multiplier))) {
      doc.multiplier = Number(multiplier);
    }
    doc.amount = Math.round(doc.hours * (doc.hourlyRate || 0) * (doc.multiplier || 1.5));

    if (status && ['APPROVED', 'REJECTED', 'PENDING'].includes(String(status).toUpperCase())) {
      doc.status = String(status).toUpperCase();
      if (doc.status === 'APPROVED') {
        doc.approvedBy = req.user._id;
        doc.approvedByName = req.user.name;
        doc.approvedAt = new Date();
      } else if (doc.status === 'REJECTED') {
        doc.rejectionReason = String(rejectionReason || '').trim();
      }
    }

    await doc.save();
    res.status(200).json({ success: true, message: `Overtime marked ${doc.status}.`, data: doc });
  } catch (error) {
    next(error);
  }
};

exports.syncOvertimeFromAttendance = async (req, res, next) => {
  try {
    const Attendance = require('../models/Attendance');
    const Overtime = require('../models/Overtime');
    const { month } = req.body;
    const targetMonth = month && /^\d{4}-\d{2}$/.test(month)
      ? month
      : `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

    const attendances = await Attendance.find({
      date: { $gte: `${targetMonth}-01`, $lte: `${targetMonth}-31` },
      isDeleted: { $ne: true },
      checkOutTime: { $ne: null },
      $or: [{ verificationStatus: 'VERIFIED' }, { isManual: true }],
    }).populate('userId', 'name employeeId salary workingHours salaryStructure').lean();

    let createdCount = 0;
    for (const att of attendances) {
      const emp = att.userId;
      if (!emp || !emp._id) continue;
      const struct = emp.salaryStructure || {};
      if (struct.overtimeEligible === false) continue;

      const shiftEndStr = struct.shiftEndTime || '18:00';
      const [eh, em] = shiftEndStr.split(':').map((n) => parseInt(n, 10) || 0);
      const shiftEndDt = new Date(`${att.date}T${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}:00`);
      const checkOutDt = new Date(att.checkOutTime);
      if (isNaN(shiftEndDt.getTime()) || isNaN(checkOutDt.getTime())) continue;

      const diffHours = Math.round(((checkOutDt.getTime() - shiftEndDt.getTime()) / 3600000) * 10) / 10;
      if (diffHours < 0.5) continue;

      const exists = await Overtime.findOne({ userId: emp._id, date: att.date }).lean();
      if (exists) continue;

      const workingDays = Number(struct.monthlyWorkingDays || 30);
      const dailyHours = Number(emp.workingHours || 8);
      const hourlyRate = Number(struct.hourlyRate) > 0
        ? Number(struct.hourlyRate)
        : Math.round(((Number(emp.salary || 0) / workingDays) / dailyHours) * 100) / 100;
      const mult = Number(struct.overtimeMultiplier || 1.5);

      await Overtime.create({
        userId: emp._id,
        employeeName: emp.name,
        employeeIdCode: emp.employeeId || '',
        date: att.date,
        attendanceId: att._id,
        shiftEndTime: shiftEndStr,
        actualCheckOutTime: checkOutDt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
        hours: diffHours,
        hourlyRate,
        multiplier: [1, 1.5, 2].includes(mult) ? mult : 1.5,
        amount: Math.round(diffHours * hourlyRate * mult),
        status: 'PENDING',
        reason: `Auto-detected post-${shiftEndStr} check-out`,
      });
      createdCount++;
    }

    res.status(200).json({
      success: true,
      message: `Synced ${createdCount} new overtime record(s) for ${targetMonth}.`,
      createdCount,
    });
  } catch (error) {
    next(error);
  }
};
