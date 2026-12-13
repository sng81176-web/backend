const mongoose = require("mongoose");
const User = require("../models/User");
const { generateEmployeeId } = require("../services/employeeIdService");
const { AppError } = require("../middleware/errorHandler");
const { isPasswordCompromised } = require("../utils/hibp");

const ALLOWED_ROLES = [
  "SUPER_ADMIN",
  "ADMIN",
  "SALES",
  "MANAGER",
  "DESIGNER",
  "PROJECT_MANAGER",
  "EMPLOYEE",
];

const findEmployeeById = async (id, selectPassword = false, includeDeleted = false) => {
  if (!id) return null;
  const activeClause = includeDeleted ? {} : { isDeleted: { $ne: true }, status: { $ne: "DELETED" } };
  let query = null;
  if (mongoose.Types.ObjectId.isValid(id)) {
    query = User.findOne({ _id: id, ...activeClause });
    if (selectPassword) query = query.select("+password");
    const emp = await query;
    if (emp) return emp;
  }
  query = User.findOne({ $or: [{ employeeId: id }, { email: id }], ...activeClause });
  if (selectPassword) query = query.select("+password");
  return await query;
};

const isRequesterAdmin = (user) => {
  if (!user) return false;
  const role = (user.role || "").toUpperCase();
  const email = (user.email || "").toLowerCase();
  const superEmail = (process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com").toLowerCase();
  return (
    role === "SUPER_ADMIN" ||
    role === "SUPERADMIN" ||
    email === superEmail ||
    user.employeeId === "EMP001" ||
    ((role === "ADMIN" || role.includes("ADMIN")) && user.isAdminPanelEnabled === true)
  );
};

/**
 * GET /api/employees
 * Admin: full active employee list
 * Employee: active directory without sensitive salary/auth fields
 */
exports.getAllEmployees = async (req, res, next) => {
  try {
    const { search, status, role } = req.query;

    const filter = {
      isDeleted: { $ne: true },
      status: { $ne: "DELETED" },
    };

    if (role && role.toUpperCase() !== "ALL") {
      filter.role = role.toUpperCase();
    }

    if (status && ["ACTIVE", "INACTIVE", "SUSPENDED"].includes(status.toUpperCase())) {
      filter.status = status.toUpperCase();
    }

    if (search && search.trim()) {
      const searchRegex = new RegExp(search.trim(), "i");
      filter.$or = [
        { name: searchRegex },
        { email: searchRegex },
        { employeeId: searchRegex },
        { department: searchRegex },
        { designation: searchRegex },
      ];
    }

    const isAdmin = isRequesterAdmin(req.user);
    let query = User.find(filter).sort({ createdAt: -1 });
    if (!isAdmin) {
      query = query.select("name email employeeId role department designation avatar status");
    }
    const employees = await query;

    res.status(200).json({
      success: true,
      count: employees.length,
      employees,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/employees
 * Admin only — create a new user/employee/admin
 */
exports.createEmployee = async (req, res, next) => {
  try {
    const {
      name,
      email,
      password,
      phone,
      role,
      department,
      designation,
      joiningDate,
      salary,
      workingHours,
      isAdminPanelEnabled,
      permissions,
    } = req.body;

    const targetEmail = (email || "").toLowerCase().trim();
    const inputEmpId = req.body.employeeId
      ? req.body.employeeId.trim().toUpperCase()
      : null;

    const existingUser = await User.findOne({
      $or: [
        { email: targetEmail },
        ...(inputEmpId ? [{ employeeId: inputEmpId }] : []),
      ],
    });

    if (existingUser) {
      if (req.body.isUpdate === true || req.body.updateExisting === true) {
        if (role && ALLOWED_ROLES.includes(role.toUpperCase())) {
          existingUser.role = role.toUpperCase();
        }
        if (name) existingUser.name = name.trim();
        if (phone) existingUser.phone = phone.trim();
        if (department !== undefined) existingUser.department = department;
        if (designation !== undefined) existingUser.designation = designation;
        if (salary !== undefined) existingUser.salary = Number(salary);
        if (workingHours !== undefined)
          existingUser.workingHours = Number(workingHours);
        if (joiningDate) existingUser.joiningDate = joiningDate;
        if (isAdminPanelEnabled !== undefined)
          existingUser.isAdminPanelEnabled = Boolean(isAdminPanelEnabled);
        if (permissions)
          existingUser.permissions = {
            ...existingUser.permissions,
            ...permissions,
          };
        if (password) existingUser.password = password;

        await existingUser.save();

        const io = req.app.get("io");
        if (io) {
          io.emit("employee_updated", {
            type: "UPDATED",
            employee: existingUser,
          });
          io.emit("dashboard_updated", { type: "EMPLOYEE_UPDATED" });
        }

        return res.status(200).json({
          success: true,
          message: `Employee ${existingUser.employeeId || targetEmail} updated successfully.`,
          employee: existingUser,
        });
      }

      const dupId = existingUser.employeeId || inputEmpId || targetEmail;
      return res.status(409).json({
        success: false,
        message: `Employee ID ${dupId} is already registered.`,
      });
    }

    const isCompromised = await isPasswordCompromised(password);
    const requesterIsSuper =
      req.user?.role === "SUPER_ADMIN" ||
      req.user?.email ===
        (
          process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com"
        ).toLowerCase();

    if (isCompromised && !requesterIsSuper) {
      return res.status(400).json({
        success: false,
        message:
          "This password has appeared in a data breach. Please choose a stronger password.",
      });
    }

    // Auto-generate unique employee ID if not provided
    const employeeId = inputEmpId || (await generateEmployeeId());

    const userRole =
      role && ALLOWED_ROLES.includes(role.toUpperCase())
        ? role.toUpperCase()
        : "EMPLOYEE";

    const defaultPermissions = {
      dashboard: true,
      tasks: true,
      crm: true,
      projects: true,
      salary: true,
      attendance: true,
      quotation: true,
      reports: true,
      administration: true,
    };

    const isPrivilegedRole = userRole === "ADMIN" || userRole === "SUPER_ADMIN";

    const employee = await User.create({
      name: (name || "").trim(),
      email: targetEmail,
      password,
      phone: phone || "",
      role: userRole,
      employeeId,
      department: department || "",
      designation: designation || "",
      joiningDate: joiningDate || new Date(),
      salary: salary || 0,
      workingHours: workingHours || 8,
      status: "ACTIVE",
      isAdminPanelEnabled:
        isAdminPanelEnabled !== undefined
          ? Boolean(isAdminPanelEnabled) && userRole !== "EMPLOYEE"
          : isPrivilegedRole,
      permissions: permissions
        ? isPrivilegedRole
          ? { ...defaultPermissions, ...permissions }
          : permissions
        : isPrivilegedRole
          ? defaultPermissions
          : {},
    });

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_updated", { type: "CREATED", employee });
      io.emit("dashboard_updated", { type: "EMPLOYEE_CREATED" });
    }

    res.status(201).json({
      success: true,
      message: "Account created successfully.",
      employee,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/employees/:id
 * Admin only — get a single employee by ID
 */
exports.getEmployee = async (req, res, next) => {
  try {
    const employee = await User.findById(req.params.id);

    if (!employee) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    res.status(200).json({
      success: true,
      employee,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/employees/:id
 * Admin only — update user details (including role, panel access, permissions)
 */
exports.updateEmployee = async (req, res, next) => {
  try {
    const {
      name,
      email,
      phone,
      role,
      department,
      designation,
      joiningDate,
      salary,
      workingHours,
      status,
      isAdminPanelEnabled,
      permissions,
      password,
    } = req.body;

    const user = await User.findById(req.params.id).select("+password");

    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    const requesterIsSuper =
      req.user?.role === "SUPER_ADMIN" ||
      req.user?.email ===
        (
          process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com"
        ).toLowerCase();
    const targetIsSuper =
      user.role === "SUPER_ADMIN" ||
      user.email ===
        (
          process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com"
        ).toLowerCase();

    if (targetIsSuper && !requesterIsSuper) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can modify a Super Admin account.",
      });
    }

    if (role && role.toUpperCase() === "SUPER_ADMIN" && !requesterIsSuper) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can assign the Super Admin role.",
      });
    }

    if (name !== undefined) user.name = name;
    if (email !== undefined && email.trim())
      user.email = email.toLowerCase().trim();
    if (phone !== undefined) user.phone = phone;
    if (role !== undefined && ALLOWED_ROLES.includes(role.toUpperCase())) {
      user.role = role.toUpperCase();
    }
    if (department !== undefined) user.department = department;
    if (designation !== undefined) user.designation = designation;
    if (joiningDate !== undefined) user.joiningDate = joiningDate;
    if (salary !== undefined) user.salary = salary;
    if (workingHours !== undefined) user.workingHours = workingHours;
    if (
      status !== undefined &&
      ["ACTIVE", "INACTIVE"].includes(status.toUpperCase())
    ) {
      user.status = status.toUpperCase();
    }
    if (isAdminPanelEnabled !== undefined)
      user.isAdminPanelEnabled = Boolean(isAdminPanelEnabled);
    if (permissions !== undefined) {
      user.permissions = permissions;
      user.markModified("permissions");
    }
    if (password && password.length >= 6) {
      user.password = password; // Pre-save hook will hash password automatically with bcryptjs
    }

    await user.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_updated", { type: "UPDATED", employee: user });
      io.emit("dashboard_updated", { type: "EMPLOYEE_UPDATED" });
    }

    res.status(200).json({
      success: true,
      message: "User updated successfully.",
      employee: user,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/employees/:id/status
 * Admin only — toggle user status between ACTIVE and INACTIVE
 */
exports.toggleStatus = async (req, res, next) => {
  try {
    const employee = await User.findById(req.params.id);

    if (!employee) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    if (
      req.body &&
      req.body.status &&
      ["ACTIVE", "INACTIVE"].includes(req.body.status.toUpperCase())
    ) {
      employee.status = req.body.status.toUpperCase();
    } else {
      employee.status = employee.status === "ACTIVE" ? "INACTIVE" : "ACTIVE";
    }
    await employee.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_updated", { type: "STATUS_TOGGLED", employee });
      io.emit("dashboard_updated", { type: "EMPLOYEE_STATUS" });
    }

    res.status(200).json({
      success: true,
      message: `User account status set to ${employee.status} successfully.`,
      employee,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/employees/:id/reset-password
 * Super Admin only — reset password for user
 */
exports.resetPassword = async (req, res, next) => {
  try {
    const { password } = req.body;
    if (!password || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters.",
      });
    }

    const user = await User.findById(req.params.id).select("+password");
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    user.password = password; // Pre-save hook will hash password automatically with bcryptjs
    await user.save();

    res.status(200).json({
      success: true,
      message: `Password reset successfully for ${user.name}.`,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/employees/:id/panel-access
 * Super Admin only — toggle Admin Panel access for user
 */
exports.togglePanelAccess = async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    if (req.body.isAdminPanelEnabled !== undefined) {
      user.isAdminPanelEnabled = Boolean(req.body.isAdminPanelEnabled);
    } else {
      user.isAdminPanelEnabled = !user.isAdminPanelEnabled;
    }
    await user.save();

    res.status(200).json({
      success: true,
      message: `Admin Panel access ${user.isAdminPanelEnabled ? "enabled" : "disabled"} for ${user.name}.`,
      employee: user,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/employees/:id
 * Super Admin / Admin — SAFE SOFT DELETION (preserves Payroll, Attendance, Project, CRM & Audit history)
 */
exports.deleteEmployee = async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    if (
      user.role === "SUPER_ADMIN" ||
      user.employeeId === "EMP001" ||
      user.email ===
        (
          process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com"
        ).toLowerCase()
    ) {
      return res.status(403).json({
        success: false,
        message: "Primary Super Admin account cannot be deleted.",
      });
    }

    if (user._id.toString() === req.user._id.toString()) {
      return res.status(400).json({
        success: false,
        message: "You cannot delete your own active account.",
      });
    }

    if (user.isDeleted || user.status === "DELETED") {
      return res.status(400).json({
        success: false,
        message: `User '${user.name}' is already deleted.`,
      });
    }

    const reason = String(req.body?.reason || req.query?.reason || "").trim().slice(0, 500);
    const now = new Date();

    user.isDeleted = true;
    user.status = "DELETED";
    user.accessStatus = "SUSPENDED";
    user.deletedAt = now;
    user.deletedBy = req.user._id;
    user.deletedByName = req.user.name || "Super Admin";
    user.deletionReason = reason;
    user.isAdminPanelEnabled = false;
    user.refreshTokens = [];
    user.passwordChangedAt = now;
    user.employeeAppPermissions = {
      dashboard: false,
      crm: false,
      employees: false,
      attendance: false,
      projects: false,
      tasks: false,
      reports: false,
      bikeTracking: false,
      settings: false,
      salary: false,
      quotation: false,
    };

    await user.save();

    try {
      const AuditLog = require("../models/AuditLog");
      await AuditLog.create({
        userId: req.user._id,
        userName: req.user.name || "Super Admin",
        userRole: req.user.role || "SUPER_ADMIN",
        action: "EMPLOYEE_SOFT_DELETED",
        targetEmployeeId: user._id,
        targetEmployeeCode: user.employeeId || "",
        targetEmployeeName: user.name,
        deletedBy: req.user._id,
        deletedByName: req.user.name || "Super Admin",
        deletedAt: now,
        deletionReason: reason,
        description: `Soft-deleted employee ${user.name} (${user.employeeId || "N/A"})${reason ? ` — Reason: ${reason}` : ""}`,
      });
    } catch (auditErr) {
      console.warn("AuditLog error in deleteEmployee:", auditErr.message);
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_updated", { type: "DELETED", userId: user._id.toString() });
      io.emit("dashboard_updated", { type: "EMPLOYEE_DELETED" });
      io.emit("force_logout", { userId: user._id.toString(), reason: "ACCOUNT_DELETED" });
    }

    res.status(200).json({
      success: true,
      message: `Employee '${user.name}' safely moved to Deleted Employees. Historical payroll, attendance & project records are preserved.`,
      employee: user,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/employees/deleted
 * Super Admin / Admin — list soft-deleted employees with historical context
 */
exports.getDeletedEmployees = async (req, res, next) => {
  try {
    const employees = await User.find({
      $or: [{ isDeleted: true }, { status: "DELETED" }],
    }).sort({ deletedAt: -1, updatedAt: -1 });

    res.status(200).json({
      success: true,
      count: employees.length,
      employees,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/employees/:id/restore
 * Super Admin / Admin — restore a soft-deleted employee following role & permission rules
 */
exports.restoreEmployee = async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ success: false, message: "Employee not found." });
    }

    if (!user.isDeleted && user.status !== "DELETED") {
      return res.status(400).json({ success: false, message: "Employee is already active." });
    }

    const now = new Date();
    const roleUpper = (user.role || "EMPLOYEE").toUpperCase();
    const isAdminRole = roleUpper === "ADMIN" || roleUpper === "SUPER_ADMIN";

    user.isDeleted = false;
    user.status = "ACTIVE";
    user.accessStatus = "APPROVED";
    user.restoredAt = now;
    user.restoredBy = req.user._id;
    user.restoredByName = req.user.name || "Super Admin";
    user.isAdminPanelEnabled = isAdminRole ? Boolean(req.body?.isAdminPanelEnabled ?? true) : false;

    if (req.body?.employeeAppPermissions && typeof req.body.employeeAppPermissions === "object") {
      user.employeeAppPermissions = {
        ...user.employeeAppPermissions,
        ...req.body.employeeAppPermissions,
      };
    } else {
      user.employeeAppPermissions = {
        dashboard: true,
        crm: roleUpper === "SALES" || roleUpper === "MANAGER",
        employees: false,
        attendance: true,
        projects: true,
        tasks: true,
        reports: false,
        bikeTracking: false,
        settings: true,
        salary: true,
        quotation: roleUpper === "SALES" || roleUpper === "DESIGNER" || roleUpper === "MANAGER",
      };
    }

    await user.save();

    try {
      const AuditLog = require("../models/AuditLog");
      await AuditLog.create({
        userId: req.user._id,
        userName: req.user.name || "Super Admin",
        userRole: req.user.role || "SUPER_ADMIN",
        action: "EMPLOYEE_RESTORED",
        targetEmployeeId: user._id,
        targetEmployeeCode: user.employeeId || "",
        targetEmployeeName: user.name,
        description: `Restored employee ${user.name} (${user.employeeId || "N/A"})`,
      });
    } catch (auditErr) {
      console.warn("AuditLog error in restoreEmployee:", auditErr.message);
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_updated", { type: "RESTORED", userId: user._id.toString() });
      io.emit("dashboard_updated", { type: "EMPLOYEE_RESTORED" });
    }

    res.status(200).json({
      success: true,
      message: `Employee '${user.name}' restored successfully.`,
      employee: user,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/employees/:id/access-status
 * Admin / Super Admin — approve/give access or suspend access for an employee
 */
exports.updateAccessStatus = async (req, res, next) => {
  try {
    const { accessStatus } = req.body;
    const validStatuses = [
      "PENDING",
      "APPROVED",
      "ACTIVE",
      "SUSPENDED",
      "REJECTED",
    ];

    if (!accessStatus || !validStatuses.includes(accessStatus.toUpperCase())) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid access status. Must be one of: PENDING, APPROVED, ACTIVE, SUSPENDED, REJECTED",
      });
    }

    const employee = await findEmployeeById(req.params.id);
    if (!employee) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    const targetStatus = accessStatus.toUpperCase();
    employee.accessStatus = targetStatus;

    if (targetStatus === "APPROVED" || targetStatus === "ACTIVE") {
      employee.status = "ACTIVE";
    } else if (targetStatus === "SUSPENDED" || targetStatus === "REJECTED") {
      employee.status = "INACTIVE";
    }

    await employee.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_updated", { type: "ACCESS_STATUS_UPDATED", employee });
      io.emit("dashboard_updated", { type: "EMPLOYEE_ACCESS_UPDATED" });
    }

    res.status(200).json({
      success: true,
      message: `Employee access status updated to ${targetStatus} successfully.`,
      employee,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/employees/:id/salary-setup
 * Admin / Super Admin — configure or update salary settings for EXISTING employeeId
 */
exports.updateSalarySetup = async (req, res, next) => {
  try {
    const {
      basicSalary,
      basic,
      allowances,
      hra,
      bonus,
      overtimeRate,
      effectiveFrom,
    } = req.body;

    const employee = await findEmployeeById(req.params.id);
    if (!employee) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    const bSalary = Number(
      basicSalary !== undefined ? basicSalary : basic || 0,
    );
    const allw = Number(allowances || 0);
    const h = Number(hra || 0);
    const bns = Number(bonus || 0);
    const otRate = Number(overtimeRate || 200);

    const totalSalary = bSalary + allw + h;
    const workingDays = Math.max(1, Number(employee.salaryStructure?.monthlyWorkingDays || 30));
    const workingHrs = Math.max(1, Number(employee.workingHours || 8));
    const dailyRate = Math.round((totalSalary / workingDays) * 100) / 100;
    const hourlyRate = Math.round((dailyRate / workingHrs) * 100) / 100;

    employee.salary = totalSalary;
    employee.salaryStructure = {
      ...(employee.salaryStructure?.toObject?.() || employee.salaryStructure || {}),
      basic: bSalary,
      allowances: allw,
      hra: h,
      bonus: bns,
      overtimeRate: otRate,
      monthlyWorkingDays: workingDays,
      dailyRate,
      hourlyRate,
      effectiveDate: effectiveFrom ? new Date(effectiveFrom) : new Date(),
    };

    employee.salaryStatus =
      employee.salaryStatus === "NOT_SET" ? "ACTIVE" : "UPDATED";

    await employee.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_updated", { type: "SALARY_UPDATED", employee });
      io.emit("dashboard_updated", { type: "EMPLOYEE_SALARY_UPDATED" });
    }
    try {
      const { broadcastEntityChange } = require("../utils/socketSync");
      broadcastEntityChange(req, "salary", "update", {
        employeeId: employee._id,
        name: employee.name,
        salary: employee.salary,
        salaryStructure: employee.salaryStructure,
      });
    } catch {
      // ignore if socketSync unavailable
    }

    res.status(200).json({
      success: true,
      message: `Salary for ${employee.name} (${employee.employeeId || "EMP"}) updated to ₹${totalSalary.toLocaleString("en-IN")}.`,
      employee,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/employees/:id/documents
 * Upload an HR/Employee document to Google Drive (Employee Documents folder)
 */
exports.uploadEmployeeDocument = async (req, res, next) => {
  try {
    const targetUserId = req.params.id;
    const isAdmin =
      req.user.role === "ADMIN" || req.user.role === "SUPER_ADMIN";
    const isSelf = req.user._id.toString() === targetUserId;

    if (!isAdmin && !isSelf) {
      return res.status(403).json({
        success: false,
        message:
          "Access denied: You are not authorized to upload documents for another employee.",
      });
    }

    const user = await User.findById(targetUserId);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const googleDriveService = require("../services/googleDrive.service");
    const documentType = req.body.documentType || "General Document";
    const uploadedDocs = [];

    // Process uploaded files (Multer disk stream, memory buffer, or base64)
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const driveRes = await googleDriveService.uploadFileToDrive({
          filePath: file.path,
          buffer: file.buffer,
          fileSize: file.size,
          fileName: file.originalname,
          mimeType: file.mimetype,
          folderType: "Employee Documents",
        });

        const docRecord = {
          documentType,
          fileName: driveRes.fileName,
          originalName: file.originalname,
          driveFileId: driveRes.driveFileId,
          driveUrl: driveRes.driveUrl,
          fileUrl: `/api/files/drive/${driveRes.driveFileId}`,
          fileType: driveRes.mimeType,
          fileSize: driveRes.fileSize,
          folderType: "Employee Documents",
          uploadedBy: req.user._id,
          uploadedAt: new Date(),
        };

        user.documents.push(docRecord);
        uploadedDocs.push(docRecord);
      }
    } else if (req.body.base64Data || req.body.base64) {
      const fileName = req.body.fileName || `doc_${Date.now()}.pdf`;
      const mimeType = req.body.mimeType || "application/pdf";
      const cleanBase64 = (req.body.base64Data || req.body.base64).replace(
        /^data:[^;]+;base64,/,
        "",
      );
      const buffer = Buffer.from(cleanBase64, "base64");

      const driveRes = await googleDriveService.uploadFileToDrive({
        buffer,
        fileName,
        mimeType,
        folderType: "Employee Documents",
      });

      const docRecord = {
        documentType,
        fileName: driveRes.fileName,
        originalName: fileName,
        driveFileId: driveRes.driveFileId,
        driveUrl: driveRes.driveUrl,
        fileUrl: `/api/files/drive/${driveRes.driveFileId}`,
        fileType: driveRes.mimeType,
        fileSize: driveRes.fileSize,
        folderType: "Employee Documents",
        uploadedBy: req.user._id,
        uploadedAt: new Date(),
      };

      user.documents.push(docRecord);
      uploadedDocs.push(docRecord);
    } else {
      return res.status(400).json({
        success: false,
        message: "No document file provided for upload.",
      });
    }

    await user.save();

    res.status(201).json({
      success: true,
      message: "Employee document uploaded successfully.",
      documents: uploadedDocs,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/employees/:id/documents
 * List documents for specified employee (Strict authorization check)
 */
exports.getEmployeeDocuments = async (req, res, next) => {
  try {
    const targetUserId = req.params.id;
    const isAdmin =
      req.user.role === "ADMIN" || req.user.role === "SUPER_ADMIN";
    const isSelf = req.user._id.toString() === targetUserId;

    if (!isAdmin && !isSelf) {
      return res.status(403).json({
        success: false,
        message:
          "Access denied: You cannot access documents belonging to another employee.",
      });
    }

    const user = await User.findById(targetUserId).select(
      "documents name employeeId",
    );
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    res.status(200).json({
      success: true,
      employeeId: user.employeeId,
      name: user.name,
      documents: user.documents || [],
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/employee/permissions
 * GET /api/employees/permissions
 * GET /api/employees/my-permissions
 * Get logged-in employee's app permissions
 */
exports.getMyAppPermissions = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found." });
    }

    const isFullAdmin = user.role === "SUPER_ADMIN" || user.role === "ADMIN";

    const defaultAppPerms = {
      dashboard: true,
      crm: isFullAdmin ? true : false,
      employees: isFullAdmin ? true : false,
      attendance: true,
      projects: isFullAdmin ? true : false,
      tasks: isFullAdmin ? true : false,
      reports: isFullAdmin ? true : false,
      bikeTracking: isFullAdmin ? true : false,
      settings: true,
      salary: isFullAdmin ? true : false,
      quotation: isFullAdmin ? true : false,
    };

    const employeeAppPermissions = {
      ...defaultAppPerms,
      ...(user.employeeAppPermissions || {}),
    };

    if (isFullAdmin) {
      Object.keys(defaultAppPerms).forEach((key) => {
        employeeAppPermissions[key] = true;
      });
    }

    res.status(200).json({
      success: true,
      employeeAppPermissions,
      permissions: employeeAppPermissions,
      user: {
        _id: user._id,
        employeeId: user.employeeId,
        name: user.name,
        email: user.email,
        role: user.role,
        status: user.status,
        accessStatus: user.accessStatus,
        salaryStatus: user.salaryStatus,
        employeeAppPermissions,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/employees/:id/app-permissions
 * Super Admin — get employee app permissions by ID
 */
exports.getEmployeeAppPermissions = async (req, res, next) => {
  try {
    const employee = await findEmployeeById(req.params.id);
    if (!employee) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const defaultAppPerms = {
      dashboard: true,
      crm: false,
      employees: false,
      attendance: true,
      projects: false,
      tasks: false,
      reports: false,
      bikeTracking: false,
      settings: true,
      salary: false,
      quotation: false,
    };

    const employeeAppPermissions = {
      ...defaultAppPerms,
      ...(employee.employeeAppPermissions || {}),
    };

    res.status(200).json({
      success: true,
      employeeId: employee.employeeId,
      name: employee.name,
      employeeAppPermissions,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/employee/permissions/:employeeId
 * PUT /api/employees/:id/app-permissions
 * Super Admin — update employee app permissions
 */
exports.updateAppPermissions = async (req, res, next) => {
  try {
    const targetId = req.params.id || req.params.employeeId;
    const employee = await findEmployeeById(targetId);
    if (!employee) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }

    const permsInput =
      req.body.employeeAppPermissions || req.body.permissions || req.body;

    const currentPerms = employee.employeeAppPermissions || {
      dashboard: true,
      crm: false,
      employees: false,
      attendance: true,
      projects: false,
      tasks: false,
      reports: false,
      bikeTracking: false,
      settings: true,
      salary: false,
      quotation: false,
    };

    const updatedPerms = {
      dashboard:
        permsInput.dashboard !== undefined
          ? Boolean(permsInput.dashboard)
          : Boolean(currentPerms.dashboard),
      crm:
        permsInput.crm !== undefined
          ? Boolean(permsInput.crm)
          : Boolean(currentPerms.crm),
      employees:
        permsInput.employees !== undefined
          ? Boolean(permsInput.employees)
          : Boolean(currentPerms.employees),
      attendance:
        permsInput.attendance !== undefined
          ? Boolean(permsInput.attendance)
          : Boolean(currentPerms.attendance),
      projects:
        permsInput.projects !== undefined
          ? Boolean(permsInput.projects)
          : Boolean(currentPerms.projects),
      tasks:
        permsInput.tasks !== undefined
          ? Boolean(permsInput.tasks)
          : Boolean(currentPerms.tasks),
      reports:
        permsInput.reports !== undefined
          ? Boolean(permsInput.reports)
          : Boolean(currentPerms.reports),
      bikeTracking:
        permsInput.bikeTracking !== undefined
          ? Boolean(permsInput.bikeTracking)
          : Boolean(currentPerms.bikeTracking),
      settings:
        permsInput.settings !== undefined
          ? Boolean(permsInput.settings)
          : Boolean(currentPerms.settings ?? true),
      salary:
        permsInput.salary !== undefined
          ? Boolean(permsInput.salary)
          : Boolean(currentPerms.salary),
      quotation:
        permsInput.quotation !== undefined
          ? Boolean(permsInput.quotation)
          : permsInput.quotations !== undefined
            ? Boolean(permsInput.quotations)
            : Boolean(currentPerms.quotation),
    };

    employee.employeeAppPermissions = updatedPerms;
    await employee.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("employee_permissions_updated", {
        employeeId: employee._id,
        customId: employee.employeeId,
        employeeAppPermissions: updatedPerms,
      });
      io.emit("entity_changed", {
        entity: "employee",
        action: "permissions_updated",
        data: {
          employeeId: employee._id,
          employeeAppPermissions: updatedPerms,
        },
      });
    }

    res.status(200).json({
      success: true,
      message: `Employee app permissions updated successfully for ${employee.name}.`,
      employeeAppPermissions: employee.employeeAppPermissions,
      employee,
    });
  } catch (error) {
    next(error);
  }
};
