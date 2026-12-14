const crypto = require('crypto');

function getEncryptionKey() {
  const secret =
    process.env.META_TOKEN_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    (process.env.NODE_ENV !== 'production' ? 'dev-only-token-encryption-key' : '');
  if (!secret) {
    throw new Error('META_TOKEN_ENCRYPTION_KEY or JWT_SECRET must be set in production.');
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

exports.encryptToken = (plainText) => {
  if (!plainText) return '';
  const iv = crypto.randomBytes(12);
  const key = getEncryptionKey();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(String(plainText), 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
};

exports.decryptToken = (cipherText) => {
  if (!cipherText || !String(cipherText).includes(':')) return '';
  try {
    const [ivHex, authTagHex, encrypted] = String(cipherText).split(':');
    if (!ivHex || !authTagHex || !encrypted) return '';
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    console.error('❌ [TokenCrypto] Failed to decrypt token:', err.message);
    return '';
  }
};
