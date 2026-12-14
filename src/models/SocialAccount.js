const mongoose = require('mongoose');

const SocialAccountSchema = new mongoose.Schema(
  {
    ownerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    metaUserId: {
      type: String,
      trim: true,
      default: '',
    },
    metaUserName: {
      type: String,
      trim: true,
      default: '',
    },
    pageId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    pageName: {
      type: String,
      required: true,
      trim: true,
    },
    instagramBusinessAccountId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    instagramUsername: {
      type: String,
      trim: true,
      default: '',
    },
    encryptedPageAccessToken: {
      type: String,
      required: true,
      select: false,
    },
    encryptedUserAccessToken: {
      type: String,
      default: '',
      select: false,
    },
    tokenExpiresAt: {
      type: Date,
      default: null,
    },
    scopes: {
      type: [String],
      default: [],
    },
    webhookSubscribed: {
      type: Boolean,
      default: false,
    },
    defaultAssignedEmployee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    status: {
      type: String,
      enum: ['CONNECTED', 'EXPIRED', 'DISCONNECTED'],
      default: 'CONNECTED',
      index: true,
    },
    lastSyncedAt: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

SocialAccountSchema.index({ ownerUserId: 1, pageId: 1 }, { unique: true });

module.exports = mongoose.model('SocialAccount', SocialAccountSchema);
