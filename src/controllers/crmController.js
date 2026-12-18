const Lead = require("../models/Lead");
const Client = require("../models/Client");
const FollowUp = require("../models/FollowUp");
const Consultation = require("../models/Consultation");
const Project = require("../models/Project");
const AuditLog = require("../models/AuditLog");
const Notification = require("../models/Notification");
const googleDriveService = require("../services/googleDrive.service");

async function persistCrmLeadFiles(req, userId = null) {
  const uploaded = [];
  const rawFiles = Array.isArray(req.files)
    ? req.files
    : req.file
      ? [req.file]
      : [];

  for (const file of rawFiles) {
    const driveRes = await googleDriveService.uploadSourceToDrive({
      file,
      fileName: file.originalname,
      mimeType: file.mimetype,
      folderType: "CRM Files",
    });
    uploaded.push({
      fileName: driveRes.fileName,
      originalName: file.originalname || driveRes.fileName,
      driveFileId: driveRes.driveFileId,
      driveUrl: driveRes.driveUrl,
      fileUrl: driveRes.fileUrl,
      fileType: driveRes.mimeType,
      fileSize: driveRes.fileSize,
      folderType: "CRM Files",
      uploadedBy: userId || undefined,
      uploadedAt: new Date(),
    });
  }

  let bodyAttachments = req.body?.attachments;
  if (typeof bodyAttachments === "string") {
    try {
      bodyAttachments = JSON.parse(bodyAttachments);
    } catch {
      bodyAttachments = [];
    }
  }
  if (Array.isArray(bodyAttachments)) {
    for (const att of bodyAttachments) {
      if (
        att &&
        (att.base64Data ||
          att.base64 ||
          (typeof att.fileUrl === "string" && att.fileUrl.startsWith("data:")))
      ) {
        const driveRes = await googleDriveService.uploadSourceToDrive({
          dataUrl:
            typeof att.fileUrl === "string" && att.fileUrl.startsWith("data:")
              ? att.fileUrl
              : undefined,
          base64: att.base64Data || att.base64,
          fileName:
            att.originalName || att.fileName || `crm_file_${Date.now()}`,
          mimeType: att.fileType || att.mimeType,
          folderType: "CRM Files",
        });
        uploaded.push({
          fileName: driveRes.fileName,
          originalName: att.originalName || att.fileName || driveRes.fileName,
          driveFileId: driveRes.driveFileId,
          driveUrl: driveRes.driveUrl,
          fileUrl: driveRes.fileUrl,
          fileType: driveRes.mimeType,
          fileSize: driveRes.fileSize,
          folderType: "CRM Files",
          uploadedBy: userId || undefined,
          uploadedAt: new Date(),
        });
      }
    }
  }

  return uploaded;
}

function parseLeadBody(req) {
  if (req.body?.data && typeof req.body.data === "string") {
    try {
      return { ...req.body, ...JSON.parse(req.body.data) };
    } catch {
      return req.body;
    }
  }
  return req.body || {};
}

// ==========================================
// 1. LEADS
// ==========================================

exports.getLeads = async (req, res, next) => {
  try {
    const mongoose = require("mongoose");
    const {
      status,
      source,
      search,
      assignedEmployee,
      startDate,
      endDate,
      campaignId,
      page,
      limit,
    } = req.query;
    const filter = {};
    if (status && status !== "All" && status !== "ALL") filter.status = status;
    if (source && source !== "All" && source !== "ALL")
      filter.leadSource = source;
    if (campaignId && campaignId !== "All" && campaignId !== "ALL") {
      filter.$or = [{ campaignId }, { campaignName: campaignId }];
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }
    if (
      assignedEmployee &&
      assignedEmployee !== "All" &&
      assignedEmployee !== "ALL"
    ) {
      if (mongoose.Types.ObjectId.isValid(assignedEmployee)) {
        filter.assignedEmployee = new mongoose.Types.ObjectId(assignedEmployee);
      }
    }
    if (search) {
      const safeSearch = String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const searchOr = [
        { name: { $regex: safeSearch, $options: "i" } },
        { phone: { $regex: safeSearch, $options: "i" } },
        { email: { $regex: safeSearch, $options: "i" } },
        { leadNumber: { $regex: safeSearch, $options: "i" } },
        { location: { $regex: safeSearch, $options: "i" } },
        { remarks: { $regex: safeSearch, $options: "i" } },
        { campaignName: { $regex: safeSearch, $options: "i" } },
        { formName: { $regex: safeSearch, $options: "i" } },
      ];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
        delete filter.$or;
      } else {
        filter.$or = searchOr;
      }
    }

    const sortDir = req.query.sort === "desc" ? -1 : 1;
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);

    const pipeline = [
      { $match: filter },
      {
        $addFields: {
          isConvertedOrder: {
            $cond: [{ $in: ["$status", ["Converted", "CLIENT_CLOSED"]] }, 1, 0],
          },
        },
      },
      {
        $sort: { isConvertedOrder: 1, leadNumber: sortDir, createdAt: sortDir },
      },
    ];
    if (!isNaN(pageNum) && !isNaN(limitNum) && limitNum > 0) {
      pipeline.push({ $skip: (Math.max(1, pageNum) - 1) * limitNum });
      pipeline.push({ $limit: limitNum });
    }
    pipeline.push({ $project: { isConvertedOrder: 0 } });

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    // Execute all 7 independent lead queries concurrently
    const [
      totalFiltered,
      leads,
      statusAgg,
      sourceAgg,
      todayCount,
      assignedCount,
      campaignsAgg,
    ] = await Promise.all([
      Lead.countDocuments(filter),
      Lead.aggregate(pipeline),
      // Overall status counts & deal values (unfiltered by status so stage tabs always reflect true totals)
      Lead.aggregate([
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            totalValue: { $sum: { $ifNull: ["$budget", 0] } },
          },
        },
      ]),
      Lead.aggregate([
        { $group: { _id: "$leadSource", count: { $sum: 1 } } },
      ]),
      Lead.countDocuments({ createdAt: { $gte: todayStart } }),
      Lead.countDocuments({ assignedEmployee: { $ne: null } }),
      Lead.aggregate([
        { $match: { campaignName: { $nin: ["", null] } } },
        {
          $group: {
            _id: "$campaignName",
            campaignId: { $first: "$campaignId" },
          },
        },
        { $sort: { _id: 1 } },
      ]),
    ]);

    const countsMap = {};
    const stageSummary = {};
    let totalAll = 0;
    let totalValueAll = 0;
    for (const row of statusAgg) {
      countsMap[row._id] = row.count;
      stageSummary[row._id] = {
        count: row.count,
        value: row.totalValue || 0,
      };
      totalAll += row.count;
      totalValueAll += row.totalValue || 0;
    }
    const sourceMap = {};
    for (const s of sourceAgg) {
      if (s._id) sourceMap[s._id] = s.count;
    }

    res.status(200).json({
      success: true,
      count: leads.length,
      total: totalFiltered,
      page: !isNaN(pageNum) && pageNum > 0 ? pageNum : 1,
      totalPages:
        !isNaN(limitNum) && limitNum > 0
          ? Math.max(1, Math.ceil(totalFiltered / limitNum))
          : 1,
      stageSummary,
      totalValueAll,
      campaigns: campaignsAgg.map((c) => ({
        name: c._id,
        id: c.campaignId || c._id,
      })),
      counts: {
        total: totalAll,
        facebook: sourceMap.Facebook || 0,
        instagram: sourceMap.Instagram || 0,
        today: todayCount,
        newLeads: (countsMap["New Lead"] || 0) + (countsMap.PENDING || 0),
        assignedLeads: assignedCount,
        convertedLeads:
          (countsMap.Converted || 0) + (countsMap.CLIENT_CLOSED || 0),
        CALL_DONE: countsMap.CALL_DONE || 0,
        FOLLOW_UP: countsMap.FOLLOW_UP || 0,
        CLIENT_CLOSED:
          (countsMap.CLIENT_CLOSED || 0) + (countsMap.Converted || 0),
        PENDING: (countsMap.PENDING || 0) + (countsMap["New Lead"] || 0),
        REJECTED: (countsMap.REJECTED || 0) + (countsMap.Lost || 0),
        raw: countsMap,
      },
      data: leads,
    });
  } catch (error) {
    next(error);
  }
};

exports.createLead = async (req, res, next) => {
  try {
    const parsedBody = parseLeadBody(req);
    const { name, phone } = parsedBody;
    if (!name || !String(name).trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Name is required" });
    }
    if (!phone || !String(phone).trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Phone is required" });
    }

    const ALLOWED_LEAD_SOURCES = [
      "Website",
      "Instagram",
      "Facebook",
      "Referral",
      "Walk-in",
      "Google Ads",
      "Architect / Broker",
      "Mobile App",
      "Other",
    ];

    let leadSource = parsedBody.leadSource || "Mobile App";
    if (!ALLOWED_LEAD_SOURCES.includes(leadSource)) {
      leadSource = "Other";
    }

    const uploadedAttachments = await persistCrmLeadFiles(req, req.user?._id);
    const existingAttachments = Array.isArray(parsedBody.attachments)
      ? parsedBody.attachments.filter((a) => a && a.driveFileId)
      : [];

    const leadNumber = await Lead.getNextLeadNumber();
    const leadData = {
      ...parsedBody,
      name: String(name).trim(),
      phone: String(phone).trim(),
      leadSource,
      leadNumber,
      attachments: [...existingAttachments, ...uploadedAttachments],
      stageHistory: [
        {
          stage: parsedBody.status || "New Lead",
          note: "Lead initially registered",
        },
      ],
    };
    delete leadData.data;

    // Prevent Mongoose ObjectId CastError / ValidationError on empty optional refs
    if (!leadData.assignedEmployee) {
      delete leadData.assignedEmployee;
    }
    if (!leadData.socialAccountId) {
      delete leadData.socialAccountId;
    }
    if (leadData.budget === "" || leadData.budget === null || Number.isNaN(Number(leadData.budget))) {
      delete leadData.budget;
    } else if (leadData.budget !== undefined) {
      leadData.budget = Number(leadData.budget);
    }

    const lead = await Lead.create(leadData);

    // Audit Log
    await AuditLog.create({
      action: "LEAD_CREATED",
      actor: req.user?.name || "Admin",
      details: `Created new lead ${lead.leadNumber} (${lead.name})`,
      targetId: lead._id,
      targetModel: "Lead",
    }).catch(() => {});

    // Notification to active admins
    try {
      const User = require("../models/User");
      const {
        createAndEmitNotification,
      } = require("../utils/notificationHelper");
      const admins = await User.find({
        role: { $in: ["ADMIN", "SUPER_ADMIN"] },
        isDeleted: { $ne: true },
        status: "ACTIVE",
      })
        .select("_id")
        .lean();
      if (admins.length > 0) {
        await createAndEmitNotification({
          req,
          recipientIds: admins.map((a) => a._id),
          senderId: req.user?._id,
          senderName: req.user?.name || "System",
          title: "New Lead Received",
          message: `Lead ${lead.leadNumber} (${lead.name}) for ${lead.propertyType} ${lead.requirement}`,
          type: "SYSTEM",
          linkId: String(lead._id),
        });
      }
    } catch {
      // Non-blocking
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "LEAD_CREATED", lead });
      io.emit("dashboard_updated", { type: "LEAD_CREATED" });
      io.emit("lead_added", { lead });
    }

    res.status(201).json({ success: true, data: lead });
  } catch (error) {
    next(error);
  }
};

exports.updateLead = async (req, res, next) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead)
      return res
        .status(404)
        .json({ success: false, message: "Lead not found" });

    const parsedBody = parseLeadBody(req);
    delete parsedBody.data;

    const actorId = req.user?._id;
    const actorName = req.user?.name || "Admin";
    const actorEmpId = req.user?.employeeId || "";

    const incomingRemark =
      parsedBody.remarks !== undefined
        ? String(parsedBody.remarks).trim()
        : parsedBody.stageNote !== undefined
          ? String(parsedBody.stageNote).trim()
          : undefined;

    if (parsedBody.status && parsedBody.status !== lead.status) {
      lead.stageHistory.push({
        previousStage: lead.status || "",
        stage: parsedBody.status,
        updatedAt: new Date(),
        updatedBy: actorId,
        updatedByName: actorName,
        updatedByEmployeeId: actorEmpId,
        note:
          incomingRemark ||
          `Status changed from ${lead.status} to ${parsedBody.status}`,
      });
    }

    if (incomingRemark !== undefined && incomingRemark !== "") {
      lead.remarks = incomingRemark;
      lead.notes = incomingRemark;
      lead.remarksHistory.push({
        text: incomingRemark,
        addedBy: actorId,
        addedByName: actorName,
        addedByEmployeeId: actorEmpId,
        createdAt: new Date(),
      });
    }

    const newlyUploaded = await persistCrmLeadFiles(req, req.user?._id);
    const {
      attachments: _ignored,
      stageHistory: _ignoredStageHistory,
      remarksHistory: _ignoredRemarksHistory,
      stageNote: _ignoredStageNote,
      ...restFields
    } = parsedBody;
    if (restFields.assignedEmployee === "") {
      restFields.assignedEmployee = null;
    }
    if (restFields.budget !== undefined && (restFields.budget === "" || Number.isNaN(Number(restFields.budget)))) {
      delete restFields.budget;
    }
    Object.assign(lead, restFields);
    if (newlyUploaded.length > 0) {
      lead.attachments.push(...newlyUploaded);
    }
    await lead.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "LEAD_UPDATED", lead });
      io.emit("dashboard_updated", { type: "LEAD_UPDATED" });
    }

    res.status(200).json({ success: true, data: lead });
  } catch (error) {
    next(error);
  }
};

exports.getLeadHistory = async (req, res, next) => {
  try {
    const lead = await Lead.findById(req.params.id).select(
      "leadNumber name status remarks notes stageHistory remarksHistory",
    );
    if (!lead)
      return res
        .status(404)
        .json({ success: false, message: "Lead not found" });
    res.status(200).json({
      success: true,
      data: {
        _id: lead._id,
        leadNumber: lead.leadNumber,
        name: lead.name,
        status: lead.status,
        remarks: lead.remarks || lead.notes || "",
        stageHistory: [...(lead.stageHistory || [])].reverse(),
        remarksHistory: [...(lead.remarksHistory || [])].reverse(),
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.uploadLeadAttachments = async (req, res, next) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead)
      return res
        .status(404)
        .json({ success: false, message: "Lead not found" });

    const newlyUploaded = await persistCrmLeadFiles(req, req.user?._id);
    if (newlyUploaded.length === 0) {
      return res
        .status(400)
        .json({
          success: false,
          message: "No valid files provided for upload.",
        });
    }

    lead.attachments.push(...newlyUploaded);
    await lead.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "LEAD_UPDATED", lead });
    }

    res.status(201).json({
      success: true,
      message: `${newlyUploaded.length} file(s) uploaded to Google Drive (CRM Files).`,
      attachments: lead.attachments,
      data: lead,
    });
  } catch (error) {
    next(error);
  }
};

exports.deleteLeadAttachment = async (req, res, next) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead)
      return res
        .status(404)
        .json({ success: false, message: "Lead not found" });

    const att = lead.attachments.id(req.params.attachmentId);
    if (!att)
      return res
        .status(404)
        .json({ success: false, message: "Attachment not found" });

    const driveId =
      att.driveFileId ||
      googleDriveService.extractDriveFileId(att.fileUrl || att.driveUrl);
    att.deleteOne();
    await lead.save();

    if (driveId) {
      googleDriveService.deleteFileFromDrive(driveId).catch(() => {});
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "LEAD_UPDATED", lead });
    }

    res
      .status(200)
      .json({
        success: true,
        message: "CRM file deleted successfully.",
        attachments: lead.attachments,
        data: lead,
      });
  } catch (error) {
    next(error);
  }
};

exports.deleteLead = async (req, res, next) => {
  try {
    const lead = await Lead.findByIdAndDelete(req.params.id);
    if (!lead)
      return res
        .status(404)
        .json({ success: false, message: "Lead not found" });

    if (Array.isArray(lead.attachments)) {
      for (const att of lead.attachments) {
        const driveId =
          att.driveFileId ||
          googleDriveService.extractDriveFileId(att.fileUrl || att.driveUrl);
        if (driveId) {
          googleDriveService.deleteFileFromDrive(driveId).catch(() => {});
        }
      }
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "LEAD_DELETED", id: req.params.id });
      io.emit("dashboard_updated", { type: "LEAD_DELETED" });
    }

    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
};

exports.convertLeadToClient = async (req, res, next) => {
  try {
    const lead = await Lead.findById(req.params.id);
    if (!lead)
      return res
        .status(404)
        .json({ success: false, message: "Lead not found" });

    // 1. Create or find Client
    let client = await Client.findOne({ phone: lead.phone });
    if (!client) {
      client = await Client.create({
        name: lead.name,
        company: lead.company || "",
        phone: lead.phone,
        email: lead.email,
        address: lead.location,
        type: "Client",
        status: "Active",
        latestActivity: `Converted from lead ${lead.leadNumber}`,
        notes: lead.notes,
      });
    }

    // 2. Optionally create a preliminary project if requested
    let project = null;
    if (req.body.createProject) {
      const pCount = await Project.countDocuments();
      project = await Project.create({
        projectId: `PR-${String(pCount + 1).padStart(5, "0")}`,
        name: `${lead.name}'s ${lead.propertyType} ${lead.requirement}`,
        client: client.name,
        clientContact: { phone: client.phone, email: client.email },
        projectAddress: lead.location,
        projectType: "Interior",
        status: "Planning",
        budget: { estimatedBudget: lead.budget || 500000 },
        value: lead.budget || 500000,
      });
    }

    // 3. Mark Lead as Converted
    lead.status = "Converted";
    lead.convertedClientId = client._id;
    if (project) lead.convertedProjectId = project._id;
    lead.stageHistory.push({
      stage: "Converted",
      note: `Successfully converted to client: ${client.name}`,
    });
    await lead.save();

    // 4. Audit Log
    await AuditLog.create({
      action: "LEAD_CONVERTED",
      actor: req.user?.name || "Admin",
      details: `Lead ${lead.leadNumber} converted to Client ${client.name}`,
      targetId: client._id,
      targetModel: "Client",
    }).catch(() => {});

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "LEAD_CONVERTED", client });
      io.emit("dashboard_updated", { type: "LEAD_CONVERTED" });
    }

    res.status(200).json({
      success: true,
      message: "Lead converted to client successfully!",
      client,
      project,
      lead,
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// 2. FOLLOW-UPS
// ==========================================

exports.getFollowUps = async (req, res, next) => {
  try {
    const { status, targetType } = req.query;
    const filter = {};
    if (status && status !== "All") filter.status = status;
    if (targetType && targetType !== "All") filter.targetType = targetType;

    const followUps = await FollowUp.find(filter).sort({ followUpDate: 1 });
    res
      .status(200)
      .json({ success: true, count: followUps.length, data: followUps });
  } catch (error) {
    next(error);
  }
};

exports.createFollowUp = async (req, res, next) => {
  try {
    const followUp = await FollowUp.create(req.body);

    // Update target nextFollowUpDate if it is a lead
    if (followUp.targetType === "Lead" && followUp.targetId) {
      await Lead.findByIdAndUpdate(followUp.targetId, {
        nextFollowUpDate: followUp.followUpDate,
      });
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "FOLLOWUP_CREATED", followUp });
      io.emit("dashboard_updated", { type: "FOLLOWUP_CREATED" });
    }

    res.status(201).json({ success: true, data: followUp });
  } catch (error) {
    next(error);
  }
};

exports.updateFollowUpStatus = async (req, res, next) => {
  try {
    const { status, completedNotes } = req.body;
    const followUp = await FollowUp.findById(req.params.id);
    if (!followUp)
      return res
        .status(404)
        .json({ success: false, message: "Follow-up not found" });

    followUp.status = status;
    if (status === "Completed") {
      followUp.completedAt = new Date();
      if (completedNotes) followUp.completedNotes = completedNotes;
    }
    await followUp.save();

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "FOLLOWUP_UPDATED", followUp });
      io.emit("dashboard_updated", { type: "FOLLOWUP_UPDATED" });
    }

    res.status(200).json({ success: true, data: followUp });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// 3. CONSULTATIONS / APPOINTMENTS
// ==========================================

exports.getConsultations = async (req, res, next) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status && status !== "All") filter.status = status;

    const consultations = await Consultation.find(filter).sort({ date: 1 });
    res
      .status(200)
      .json({
        success: true,
        count: consultations.length,
        data: consultations,
      });
  } catch (error) {
    next(error);
  }
};

exports.createConsultation = async (req, res, next) => {
  try {
    const consultation = await Consultation.create(req.body);

    // If target is lead, advance lead stage to Consultation
    if (consultation.targetType === "Lead" && consultation.targetId) {
      await Lead.findByIdAndUpdate(consultation.targetId, {
        status: "Consultation",
        $push: {
          stageHistory: {
            stage: "Consultation",
            note: `Consultation booked for ${new Date(consultation.date).toLocaleDateString()} (${consultation.meetingType})`,
          },
        },
      });
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "CONSULTATION_CREATED", consultation });
      io.emit("dashboard_updated", { type: "CONSULTATION_CREATED" });
    }

    res.status(201).json({ success: true, data: consultation });
  } catch (error) {
    next(error);
  }
};

exports.updateConsultationStatus = async (req, res, next) => {
  try {
    const { status, outcome } = req.body;
    const consultation = await Consultation.findByIdAndUpdate(
      req.params.id,
      { status, ...(outcome ? { outcome } : {}) },
      { new: true },
    );
    if (!consultation)
      return res
        .status(404)
        .json({ success: false, message: "Consultation not found" });

    const io = req.app.get("io");
    if (io) {
      io.emit("crm_updated", { type: "CONSULTATION_UPDATED", consultation });
      io.emit("dashboard_updated", { type: "CONSULTATION_UPDATED" });
    }

    res.status(200).json({ success: true, data: consultation });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// 4. SALES PIPELINE & FUNNEL ANALYTICS
// ==========================================

exports.getSalesPipeline = async (req, res, next) => {
  try {
    const stages = [
      "New Lead",
      "Contacted",
      "Qualified",
      "Consultation",
      "Site Visit",
      "Design",
      "Quotation",
      "Negotiation",
      "Approved",
      "Converted",
    ];

    const allLeads = await Lead.find();
    const totalLeads = allLeads.length;

    const stageCounts = {};
    const stageValues = {};
    stages.forEach((s) => {
      stageCounts[s] = 0;
      stageValues[s] = 0;
    });

    allLeads.forEach((lead) => {
      const s = lead.status === "Project" ? "Converted" : lead.status;
      if (stageCounts[s] !== undefined) {
        stageCounts[s]++;
        stageValues[s] += lead.budget || 0;
      }
    });

    // Compute cumulative funnel / conversion rates
    const pipelineData = stages.map((stage, idx) => {
      const count = stageCounts[stage] || 0;
      const value = stageValues[stage] || 0;
      const prevCount =
        idx === 0 ? totalLeads : stageCounts[stages[idx - 1]] || 1;
      const conversionRate =
        totalLeads > 0 ? Number(((count / totalLeads) * 100).toFixed(1)) : 0;
      const stepRate =
        prevCount > 0 ? Number(((count / prevCount) * 100).toFixed(1)) : 100;

      return {
        stage,
        count,
        value,
        conversionRate,
        stepRate,
      };
    });

    const overallConversionRate =
      totalLeads > 0
        ? Number(
            (((stageCounts["Converted"] || 0) / totalLeads) * 100).toFixed(1),
          )
        : 0;

    res.status(200).json({
      success: true,
      totalLeads,
      overallConversionRate,
      pipeline: pipelineData,
    });
  } catch (error) {
    next(error);
  }
};
