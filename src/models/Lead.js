const mongoose = require('mongoose');

const LeadSchema = new mongoose.Schema(
  {
    leadNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    company: {
      type: String,
      trim: true,
      default: '',
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      default: '',
    },
    leadSource: {
      type: String,
      enum: ['Website', 'Instagram', 'Facebook', 'WhatsApp', 'Manual', 'Referral', 'Walk-in', 'Google Ads', 'Architect / Broker', 'Mobile App', 'Other'],
      default: 'Website',
    },
    platform: {
      type: String,
      enum: ['facebook', 'instagram', 'whatsapp', 'website', 'manual', 'other'],
      default: 'manual',
      index: true,
    },
    metaLeadId: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    pageId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    pageName: {
      type: String,
      trim: true,
      default: '',
    },
    formId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    formName: {
      type: String,
      trim: true,
      default: '',
    },
    campaignId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    campaignName: {
      type: String,
      trim: true,
      default: '',
    },
    adId: {
      type: String,
      trim: true,
      default: '',
    },
    adName: {
      type: String,
      trim: true,
      default: '',
    },
    socialAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SocialAccount',
      index: true,
    },
    customFields: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    requirement: {
      type: String,
      trim: true,
      default: 'Full Home Interior',
    },
    propertyType: {
      type: String,
      enum: ['1BHK', '2BHK', '3BHK', '4BHK+', 'Villa / Bungalow', 'Penthouse', 'Office', 'Retail / Commercial', 'Other'],
      default: '3BHK',
    },
    budget: {
      type: Number,
      default: 500000,
    },
    location: {
      type: String,
      trim: true,
      default: '',
    },
    assignedEmployee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    assignedEmployeeName: {
      type: String,
      default: '',
    },
    status: {
      type: String,
      enum: [
        'New Lead',
        'Contacted',
        'Qualified',
        'Consultation',
        'Site Visit',
        'Design',
        'Quotation',
        'Negotiation',
        'Approved',
        'Converted',
        'Not Converted',
        'Lost',
        'CALL_DONE',
        'FOLLOW_UP',
        'CLIENT_CLOSED',
        'PENDING',
        'REJECTED',
      ],
      default: 'PENDING',
    },
    stageHistory: [
      {
        previousStage: { type: String, default: '' },
        stage: String,
        updatedAt: { type: Date, default: Date.now },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        updatedByName: { type: String, default: '' },
        updatedByEmployeeId: { type: String, default: '' },
        note: String,
      },
    ],
    remarks: {
      type: String,
      default: '',
    },
    remarksHistory: [
      {
        text: { type: String, required: true },
        addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        addedByName: { type: String, default: '' },
        addedByEmployeeId: { type: String, default: '' },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    notes: {
      type: String,
      default: '',
    },
    nextFollowUpDate: {
      type: Date,
    },
    convertedClientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Client',
    },
    convertedProjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
    },
    attachments: [
      {
        fileName: { type: String },
        originalName: { type: String },
        driveFileId: { type: String },
        driveUrl: { type: String },
        fileUrl: { type: String },
        fileType: { type: String },
        fileSize: { type: Number },
        folderType: { type: String, default: 'CRM Files' },
        uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
  },
  {
    timestamps: true,
  }
);

// Compute next strictly sequential leadNumber (safe after deletions)
LeadSchema.statics.getNextLeadNumber = async function () {
  const lastLead = await this.findOne({ leadNumber: /^LD-\d+$/ })
    .sort({ leadNumber: -1 })
    .select('leadNumber')
    .lean();
  const lastNum = lastLead?.leadNumber
    ? parseInt(lastLead.leadNumber.replace('LD-', ''), 10) || 0
    : 0;
  return `LD-${String(lastNum + 1).padStart(5, '0')}`;
};

// Auto-generate lead number
LeadSchema.pre('validate', async function (next) {
  if (!this.leadNumber) {
    this.leadNumber = await mongoose.model('Lead').getNextLeadNumber();
  }
  next();
});

LeadSchema.index({ status: 1 });
LeadSchema.index({ leadSource: 1 });
LeadSchema.index({ phone: 1 });
LeadSchema.index({ email: 1 });
LeadSchema.index({ assignedTo: 1 });
LeadSchema.index({ createdAt: -1 });
LeadSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('Lead', LeadSchema);
