const fs = require("fs");

/**
 * Converts a multer-uploaded file (from memory buffer or temp disk path) into a
 * persistent data URI (`data:<mimetype>;base64,...`) stored in the database so files
 * never vanish on ephemeral server restarts or between local/cloud environments.
 */
function persistUploadedFile(file, fallbackUrl = null) {
  if (!file) return fallbackUrl;
  try {
    let buffer = file.buffer;
    if (!buffer && file.path && fs.existsSync(file.path)) {
      buffer = fs.readFileSync(file.path);
      fs.unlink(file.path, () => {});
    }
    if (!buffer) return fallbackUrl;
    const mime = file.mimetype || "application/octet-stream";
    return `data:${mime};base64,${buffer.toString("base64")}`;
  } catch {
    return fallbackUrl;
  }
}

module.exports = { persistUploadedFile };
