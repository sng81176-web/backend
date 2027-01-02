const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const zlib = require("zlib");
const path = require("path");
const { errorHandler } = require("./src/middleware/errorHandler");
const { generalLimiter } = require("./src/middleware/rateLimiter");
const { MAX_FILE_SIZE_MB } = require("./src/config/uploadConfig");

const app = express();

// ── Allowed CORS origins ──────────────────────────────────────────────────────
const ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:3000",
  "http://localhost:5001",
  "https://frontenddashbord.vercel.app",
  ...(process.env.ADMIN_WEB_URL
    ? [process.env.ADMIN_WEB_URL.replace(/\/$/, "")]
    : []),
  ...(process.env.FRONTEND_URL
    ? [process.env.FRONTEND_URL.replace(/\/$/, "")]
    : []),
];

const VERCEL_PREVIEW_REGEX = /^https:\/\/frontenddashbord(?:-[a-z0-9-]+)?\.vercel\.app$/i;

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, Meta webhooks)
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin) || VERCEL_PREVIEW_REGEX.test(origin)) {
      callback(null, true);
    } else {
      console.warn(` CORS blocked origin: ${origin}`);
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "Cache-Control",
    "Pragma",
    "X-Custom-Header",
  ],
  optionsSuccessStatus: 200,
};

// ── CORS must come BEFORE helmet and all routes ───────────────────────────────
app.use(cors(corsOptions));

// ── Handle OPTIONS preflight for ALL routes explicitly ────────────────────────
app.options("*", cors(corsOptions));

app.use((req, res, next) => {
  console.log(
    `📡 [${new Date().toLocaleTimeString()}] ${req.method} ${req.originalUrl}`,
  );
  res.on("finish", () => {
    console.log(
      `✅ [${new Date().toLocaleTimeString()}] ${req.method} ${req.originalUrl} -> ${res.statusCode}`,
    );
  });
  next();
});

// ── Security headers ─────────────────────────────────────────────────────────
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

// ── Lightweight Gzip Compression for JSON responses > 1KB ─────────────────────
app.use((req, res, next) => {
  const acceptEnc = String(req.headers["accept-encoding"] || "");
  if (!acceptEnc.includes("gzip")) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    try {
      const jsonStr = JSON.stringify(body);
      if (jsonStr && jsonStr.length > 1024 && !res.headersSent) {
        const gz = zlib.gzipSync(jsonStr);
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Vary", "Accept-Encoding");
        return res.send(gz);
      }
    } catch {
      // Fallback to uncompressed json
    }
    return origJson(body);
  };
  next();
});

// ── Static uploaded files (selfies, documents) & public assets ────────────────
app.use("/uploads", express.static(path.join(__dirname, "uploads")));
app.use("/uploads", (req, res) => {
  res.status(404).json({
    success: false,
    message: `Uploaded file not found on server storage: ${req.originalUrl}`,
  });
});
app.use(
  "/hardware-accessories",
  express.static(path.join(__dirname, "public/hardware-accessories")),
);
app.use(express.static(path.join(__dirname, "public")));

// ── Body parsers ─────────────────────────────────────────────────────────────
// Allow up to MAX_FILE_SIZE_MB for upload/quotation/attachment endpoints, 10mb default for standard JSON API requests
app.use((req, res, next) => {
  if (
    req.path.includes("profile-image") ||
    req.path.includes("upload") ||
    req.path.includes("attendance") ||
    req.path.includes("tasks") ||
    req.path.includes("files") ||
    req.path.includes("quotation")
  ) {
    return express.json({ limit: `${MAX_FILE_SIZE_MB}mb` })(req, res, next);
  }
  return express.json({
    limit: "10mb",
    verify: (req, res, buf) => {
      if (req.originalUrl && req.originalUrl.startsWith("/api/webhooks/meta")) {
        req.rawBody = buf;
      }
    },
  })(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: `${MAX_FILE_SIZE_MB}mb` }));

// ── Global rate limiting (backstop — specific limits applied per-route) ───────
app.use(generalLimiter);

// ── Routes (PostgreSQL + Prisma) ──────────────────────────────────────────────
app.use("/api/health", require("./src/routes/health"));
app.get("/api/app-config", (_req, res) => res.json({ success: true, data: { modules: [] } }));
app.get("/api/settings", (_req, res) => res.json({ success: true, data: {} }));
app.use("/api/auth", require("./src/routes/prisma/authRoutes"));
app.use("/api/admin", require("./src/routes/prisma/adminRoutes"));
app.use("/api/sites", require("./src/routes/prisma/siteRoutes"));
app.use("/api/sales-funnel", require("./src/routes/prisma/salesFunnelRoutes"));
app.use("/api/dip", require("./src/routes/prisma/dipRoutes"));
app.use("/api/offer-letters", require("./src/routes/prisma/offerLetterRoutes"));
app.use("/api/webhooks/meta", require("./src/routes/prisma/metaWebhookRoutes"));
app.use("/api", require("./src/routes/prisma/dashboardRoutes"));
app.use("/api", require("./src/routes/prisma/adminRoutes"));
app.use("/api/crm", require("./src/routes/prisma/crmRoutes"));
app.use("/api", require("./src/routes/prisma/hrRoutes"));
app.use("/api", require("./src/routes/prisma/crmRoutes"));
app.use("/api", require("./src/routes/prisma/projectRoutes"));
app.use("/api", require("./src/routes/prisma/financeRoutes"));

// ── 404 handler ──────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// ── Centralized error handler ─────────────────────────────────────────────────
app.use(errorHandler);

module.exports = app;
