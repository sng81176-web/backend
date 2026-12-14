const crypto = require('crypto');
const Lead = require('../models/Lead');
const SocialAccount = require('../models/SocialAccount');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const Notification = require('../models/Notification');
const { decryptToken } = require('../utils/tokenCrypto');

const getGraphApiVersion = () => process.env.META_GRAPH_API_VERSION || 'v20.0';

exports.verifyMetaSignature = (rawBody, signatureHeader) => {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) {
    console.warn('⚠️ [MetaWebhook] META_APP_SECRET is not configured.');
    return false;
  }
  if (!signatureHeader || !rawBody) return false;

  const expectedPrefix = 'sha256=';
  if (!String(signatureHeader).startsWith(expectedPrefix)) return false;

  const providedSig = String(signatureHeader).slice(expectedPrefix.length);
  const expectedSig = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');

  try {
    const providedBuf = Buffer.from(providedSig, 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    if (providedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(providedBuf, expectedBuf);
  } catch {
    return false;
  }
};

exports.parseMetaLeadFields = (fieldData = []) => {
  const customFields = {};
  let fullName = '';
  let firstName = '';
  let lastName = '';
  let email = '';
  let phone = '';
  let location = '';
  let requirement = '';
  let budget = 500000;

  for (const field of Array.isArray(fieldData) ? fieldData : []) {
    const key = String(field.name || '').trim();
    const normKey = key.toLowerCase();
    const val = Array.isArray(field.values) && field.values.length > 0
      ? String(field.values[0] || '').trim()
      : '';
    if (!key || !val) continue;

    if (normKey === 'full_name' || normKey === 'name') {
      fullName = val;
    } else if (normKey === 'first_name') {
      firstName = val;
    } else if (normKey === 'last_name') {
      lastName = val;
    } else if (normKey === 'email' || normKey === 'email_address') {
      email = val.toLowerCase();
    } else if (
      normKey === 'phone_number' ||
      normKey === 'phone' ||
      normKey === 'mobile' ||
      normKey === 'whatsapp_number'
    ) {
      phone = val;
    } else if (normKey === 'city' || normKey === 'location' || normKey === 'state') {
      location = location ? `${location}, ${val}` : val;
    } else if (normKey.includes('budget')) {
      const parsedNum = Number(String(val).replace(/[^0-9.]/g, ''));
      if (!isNaN(parsedNum) && parsedNum > 0) budget = parsedNum;
      customFields[key] = val;
    } else if (normKey.includes('requirement') || normKey.includes('service') || normKey.includes('project')) {
      requirement = val;
      customFields[key] = val;
    } else {
      customFields[key] = val;
    }
  }

  const resolvedName = fullName || [firstName, lastName].filter(Boolean).join(' ').trim() || 'Meta Lead';
  return {
    fullName: resolvedName,
    email,
    phone: phone || 'Not Provided',
    location,
    requirement: requirement || 'Full Home Interior',
    budget,
    customFields,
  };
};

exports.resolvePlatformAndSource = (leadDetails = {}, socialAccount = null) => {
  const rawPlatform = String(leadDetails.platform || '').toLowerCase();
  const isIg =
    rawPlatform === 'ig' ||
    rawPlatform === 'instagram' ||
    (socialAccount?.instagramBusinessAccountId &&
      String(leadDetails.page_id || '') === String(socialAccount.instagramBusinessAccountId));

  return {
    leadSource: isIg ? 'Instagram' : 'Facebook',
    platform: isIg ? 'instagram' : 'facebook',
  };
};

exports.fetchMetaGraphJson = async (pathOrUrl, accessToken) => {
  const version = getGraphApiVersion();
  const url = pathOrUrl.startsWith('http')
    ? pathOrUrl
    : `https://graph.facebook.com/${version}/${pathOrUrl.replace(/^\//, '')}`;
  const sep = url.includes('?') ? '&' : '?';
  const fullUrl = accessToken ? `${url}${sep}access_token=${encodeURIComponent(accessToken)}` : url;

  const response = await fetch(fullUrl);
  const data = await response.json();
  if (!response.ok || data.error) {
    const errMsg = data?.error?.message || `Meta Graph API HTTP ${response.status}`;
    const err = new Error(errMsg);
    err.metaError = data?.error || null;
    throw err;
  }
  return data;
};

exports.fetchMetaLeadDetails = async (leadgenId, pageAccessToken) => {
  const fields = [
    'id',
    'created_time',
    'field_data',
    'ad_id',
    'ad_name',
    'adset_id',
    'adset_name',
    'campaign_id',
    'campaign_name',
    'form_id',
    'platform',
    'is_organic',
  ].join(',');
  return exports.fetchMetaGraphJson(`${leadgenId}?fields=${fields}`, pageAccessToken);
};

async function pickAssignedEmployee(socialAccount) {
  if (socialAccount?.defaultAssignedEmployee) {
    const assigned = await User.findById(socialAccount.defaultAssignedEmployee)
      .select('_id name status')
      .lean();
    if (assigned && assigned.status !== 'SUSPENDED') {
      return { assignedEmployee: assigned._id, assignedEmployeeName: assigned.name };
    }
  }
  return { assignedEmployee: undefined, assignedEmployeeName: '' };
}

exports.upsertLeadFromMetaPayload = async (
  {
    leadDetails,
    pageId = '',
    formId = '',
    formName = '',
    socialAccount = null,
  },
  io = null
) => {
  const metaLeadId = String(leadDetails?.id || '').trim();
  if (!metaLeadId) {
    return { skipped: true, reason: 'Missing Meta lead ID' };
  }

  const existing = await Lead.findOne({ metaLeadId }).select('_id leadNumber').lean();
  if (existing) {
    return { skipped: true, duplicate: true, leadId: existing._id, leadNumber: existing.leadNumber };
  }

  const parsed = exports.parseMetaLeadFields(leadDetails.field_data || []);
  const { leadSource, platform } = exports.resolvePlatformAndSource(
    { ...leadDetails, page_id: pageId },
    socialAccount
  );
  const { assignedEmployee, assignedEmployeeName } = await pickAssignedEmployee(socialAccount);
  const leadNumber = await Lead.getNextLeadNumber();

  const lead = await Lead.create({
    leadNumber,
    name: parsed.fullName,
    phone: parsed.phone,
    email: parsed.email,
    location: parsed.location,
    requirement: parsed.requirement,
    budget: parsed.budget,
    leadSource,
    platform,
    metaLeadId,
    pageId: String(pageId || socialAccount?.pageId || ''),
    pageName: socialAccount?.pageName || '',
    formId: String(formId || leadDetails.form_id || ''),
    formName: String(formName || ''),
    campaignId: String(leadDetails.campaign_id || ''),
    campaignName: String(leadDetails.campaign_name || ''),
    adId: String(leadDetails.ad_id || ''),
    adName: String(leadDetails.ad_name || ''),
    socialAccountId: socialAccount?._id || undefined,
    customFields: parsed.customFields,
    assignedEmployee,
    assignedEmployeeName,
    status: 'New Lead',
    notes: formName
      ? `Captured from ${leadSource} Instant Form (${formName})`
      : `Captured from ${leadSource} Lead Ads`,
    stageHistory: [
      {
        previousStage: '',
        stage: 'New Lead',
        note: `Auto-imported from ${leadSource} Lead Ads (Meta ID: ${metaLeadId})`,
      },
    ],
  });

  await AuditLog.create({
    action: 'META_LEAD_IMPORTED',
    actor: `${leadSource} Webhook`,
    targetId: lead._id,
    details: {
      leadNumber: lead.leadNumber,
      metaLeadId,
      leadSource,
      pageId: lead.pageId,
      formId: lead.formId,
      campaignName: lead.campaignName,
    },
  }).catch(() => {});

  if (assignedEmployee) {
    await Notification.create({
      userId: assignedEmployee,
      title: `New ${leadSource} Lead Assigned`,
      message: `${lead.name} (${lead.phone}) from ${leadSource} Lead Ads`,
      type: 'CRM_LEAD',
      relatedId: lead._id,
    }).catch(() => {});
  }

  if (io) {
    io.emit('crm_updated', {
      type: 'META_LEAD_CREATED',
      leadSource,
      leadId: lead._id,
      leadNumber: lead.leadNumber,
    });
  }

  return { skipped: false, duplicate: false, lead };
};

exports.processLeadgenEvent = async (
  { leadgenId, pageId, formId },
  io = null
) => {
  if (!leadgenId) return { skipped: true, reason: 'Missing leadgen_id' };

  const existing = await Lead.findOne({ metaLeadId: String(leadgenId) }).select('_id leadNumber').lean();
  if (existing) {
    return { skipped: true, duplicate: true, leadId: existing._id, leadNumber: existing.leadNumber };
  }

  let socialAccount = null;
  let pageAccessToken = '';

  if (pageId) {
    socialAccount = await SocialAccount.findOne({
      pageId: String(pageId),
      status: 'CONNECTED',
    }).select('+encryptedPageAccessToken');
    if (socialAccount?.encryptedPageAccessToken) {
      pageAccessToken = decryptToken(socialAccount.encryptedPageAccessToken);
    }
  }

  if (!pageAccessToken && process.env.META_PAGE_ACCESS_TOKEN) {
    pageAccessToken = process.env.META_PAGE_ACCESS_TOKEN;
  }

  if (!pageAccessToken) {
    throw new Error(`No connected Page Access Token found for pageId=${pageId}`);
  }

  const leadDetails = await exports.fetchMetaLeadDetails(leadgenId, pageAccessToken);
  return exports.upsertLeadFromMetaPayload(
    {
      leadDetails,
      pageId,
      formId: formId || leadDetails.form_id,
      socialAccount,
    },
    io
  );
};
