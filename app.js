const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");
const { errorHandler } = require("./src/middleware/errorHandler");
const { generalLimiter } = require("./src/middleware/rateLimiter");
const { MAX_FILE_SIZE_MB } = require("./src/config/uploadConfig");

const app = express();

// ── Allowed CORS origins ──────────────────────────────────────────────────────
const ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:3000",
  "http://localhost:5001",
  "https://alteraadmin.vercel.app",
  "https://alteraadmin-git-main-altera2976-design.vercel.app",
  ...(process.env.ADMIN_WEB_URL ? [process.env.ADMIN_WEB_URL.replace(/\/$/, "")] : []),
];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, Meta webhooks)
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      console.warn(`⚠️ CORS blocked origin: ${origin}`);
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "Accept", "Cache-Control", "Pragma", "X-Custom-Header"],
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
  res.on('finish', () => {
    console.log(`✅ [${new Date().toLocaleTimeString()}] ${req.method} ${req.originalUrl} -> ${res.statusCode}`);
  });
  next();
});

// ── Security headers ─────────────────────────────────────────────────────────
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

// ── Static uploaded files (selfies, documents) & public assets ────────────────
app.use("/uploads", express.static(path.join(__dirname, "uploads")));
app.use("/uploads", (req, res) => {
  res.status(404).json({
    success: false,
    message: `Uploaded file not found on server storage: ${req.originalUrl}`,
  });
});
app.use("/hardware-accessories", express.static(path.join(__dirname, "public/hardware-accessories")));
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

// ── Routes ───────────────────────────────────────────────────────────────────
app.use("/api/health", require("./src/routes/health"));
app.use("/api/auth", require("./src/routes/auth"));
app.use("/api/employees", require("./src/routes/employees"));
app.use("/api/employee", require("./src/routes/employees"));
app.use("/api/users", require("./src/routes/employees"));
app.use("/api/attendance", require("./src/routes/attendanceRoutes"));
app.use("/api/payroll", require("./src/routes/payrollRoutes"));
app.use("/api/locations", require("./src/routes/locationRoutes"));
app.use("/api/projects", require("./src/routes/projectRoutes"));
app.use("/api/tasks", require("./src/routes/taskRoutes"));
app.use("/api/issues", require("./src/routes/issueRoutes"));
app.use("/api/audit-logs", require("./src/routes/auditRoutes"));
app.use("/api/notifications", require("./src/routes/notificationRoutes"));
app.use("/api/clients", require("./src/routes/clientRoutes"));
app.use("/api/dashboard", require("./src/routes/dashboardRoutes"));
app.use("/api/reports", require("./src/routes/reportRoutes"));
app.use("/api/trips", require("./src/routes/tripRoutes"));
app.use("/api/bike-tracking", require("./src/routes/bikeTrackingRoutes"));
app.use(
  "/api/attendance/bike-tracking",
  require("./src/routes/bikeTrackingRoutes"),
);
app.use("/api/bike", require("./src/routes/bikeTrackingRoutes"));

app.use("/api/quotations", require("./src/routes/quotationRoutes"));
app.use("/api/quotation", require("./src/routes/quotationRoutes"));
app.use("/api/offer-letters", require("./src/routes/offerLetterRoutes"));
app.use("/api/offerletters", require("./src/routes/offerLetterRoutes"));
app.use("/api/offer_letters", require("./src/routes/offerLetterRoutes"));
app.use("/api/offer-letter", require("./src/routes/offerLetterRoutes"));
app.use("/api/offerletter", require("./src/routes/offerLetterRoutes"));
app.use("/api/settings", require("./src/routes/settingRoutes"));
app.use("/api/app-config", require("./src/routes/appConfigRoutes"));
app.use("/api/crm", require("./src/routes/crmRoutes"));
app.use("/api/webhooks/meta", require("./src/routes/metaWebhookRoutes"));
app.use("/api/finance", require("./src/routes/financeRoutes"));
app.use("/api/transactions", require("./src/routes/transactionRoutes"));
app.use("/api/execution", require("./src/routes/projectExecutionRoutes"));
app.use("/api/files", require("./src/routes/fileRoutes"));
app.use("/api/festivals", require("./src/routes/festivalRoutes"));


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
