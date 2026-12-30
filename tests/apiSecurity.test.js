const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const jwt = require("jsonwebtoken");
const app = require("../app");
const prisma = require("../src/config/prisma");

let server;
let baseUrl;
let adminToken;
let employeeToken;

test.before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  const users = await prisma.user.findMany({
    where: { deletedAt: null, status: "ACTIVE" },
    include: { userRoles: { include: { role: true } } },
    take: 20,
  });

  const adminUser =
    users.find((u) => u.userRoles.some((ur) => ur.role?.name === "SUPER_ADMIN")) ||
    users[0];
  assert.ok(adminUser, "Expected at least one active user in DB");

  const adminRole = adminUser.userRoles?.[0]?.role?.name || "SUPER_ADMIN";
  adminToken = jwt.sign(
    { id: adminUser.id, userId: adminUser.id, role: adminRole },
    process.env.JWT_SECRET,
    { expiresIn: "5m" }
  );

  const empUser = users.find((u) =>
    u.userRoles.every((ur) => ur.role?.name === "EMPLOYEE")
  );
  if (empUser) {
    employeeToken = jwt.sign(
      { id: empUser.id, userId: empUser.id, role: "EMPLOYEE" },
      process.env.JWT_SECRET,
      { expiresIn: "5m" }
    );
  }
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test("Public endpoints (/api/health, /api/app-config) return 200 with Helmet headers", async () => {
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  assert.equal(health.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.ok(health.headers.get("content-security-policy"));

  const cfg = await fetch(`${baseUrl}/api/app-config`);
  assert.equal(cfg.status, 200);
  const cfgJson = await cfg.json();
  assert.equal(cfgJson.success, true);
});

test("Protected endpoints reject unauthenticated requests with 401", async () => {
  const endpoints = [
    "/api/auth/me",
    "/api/sales-funnel/leads",
    "/api/dip/board",
    "/api/quotations",
    "/api/quotations/config",
    "/api/quotations/summary",
    "/api/dashboard/stats",
    "/api/crm/projects-overview",
  ];
  for (const ep of endpoints) {
    const res = await fetch(`${baseUrl}${ep}`);
    assert.equal(res.status, 401, `Expected 401 for ${ep}, got ${res.status}`);
  }
});

test("Tampered JWT token is rejected with 401", async () => {
  const res = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: "Bearer invalid.jwt.token" },
  });
  assert.equal(res.status, 401);
});

test("CORS blocks unauthorized origins", async () => {
  const res = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: "https://unauthorized-evil-origin.example" },
  });
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});

const { requireRoles } = require("../src/middleware/rbac");

test("RBAC blocks EMPLOYEE or unprivileged roles from restricted routes with 403", async () => {
  if (employeeToken) {
    const res = await fetch(`${baseUrl}/api/quotations`, {
      headers: { Authorization: `Bearer ${employeeToken}` },
    });
    assert.equal(res.status, 403);
    return;
  }

  // Fallback: verify requireRoles middleware directly when DB has no EMPLOYEE-only user
  let statusCode = null;
  let body = null;
  let nextCalled = false;
  const mockRes = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    },
  };
  requireRoles("ADMIN", "MANAGER")(
    { userRoleNames: ["EMPLOYEE"] },
    mockRes,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);
  assert.equal(body?.success, false);
});

test("Input validation rejects POST /api/sales-funnel/leads without mandatory city", async () => {
  const res = await fetch(`${baseUrl}/api/sales-funnel/leads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${adminToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Test Lead", phone: "9999999999" }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.success, false);
});

test("Authenticated admin endpoints return 200 and expected shapes", async () => {
  const checks = [
    "/api/auth/me",
    "/api/sales-funnel/leads?stage=NEW",
    "/api/dip/board",
    "/api/quotations/config",
    "/api/quotations/summary",
    "/api/dashboard/stats",
    "/api/crm/projects-overview",
  ];
  for (const ep of checks) {
    const res = await fetch(`${baseUrl}${ep}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res.status, 200, `Expected 200 for ${ep}, got ${res.status}`);
    const json = await res.json();
    assert.equal(json.success, true, `Expected success:true for ${ep}`);

    if (ep === "/api/dip/board") {
      assert.equal(json.data.stagesDef.length, 8);
      assert.ok(!json.data.stagesDef.some((s) => s.stageName === "Wall Treatments"));
    }
  }
});
