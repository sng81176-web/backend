const bcrypt = require("bcryptjs");
const prisma = require("../src/config/prisma");

const ROLES = [
  { name: "SUPER_ADMIN", description: "Full system access" },
  { name: "ADMIN", description: "Business and operational management" },
  { name: "HR", description: "Employee and attendance management" },
  { name: "MANAGER", description: "Team, tasks, leads and projects" },
  { name: "SALES_EXECUTIVE", description: "Leads, CRM and quotations" },
  { name: "ACCOUNTANT", description: "Transactions and expenses" },
  { name: "EMPLOYEE", description: "Personal profile, tasks and attendance" },
];

const DEPARTMENTS = [
  { name: "Interior Design", description: "2D/3D interior design & concepts" },
  { name: "Site Execution", description: "Site supervision & civil execution" },
  { name: "Sales & CRM", description: "Lead management & client consultations" },
  { name: "Finance & Accounts", description: "Billing, transactions & expenses" },
  { name: "Human Resources", description: "Recruitment, attendance & payroll" },
];

const LEAD_SOURCES = ["Website", "Meta Ads", "Referral", "Walk-in", "Architect Partner"];
const EXPENSE_CATEGORIES = ["Materials", "Labor & Contractors", "Site Travel", "Office & Utilities", "Marketing"];

async function main() {
  for (const role of ROLES) {
    await prisma.role.upsert({
      where: { name: role.name },
      update: { description: role.description },
      create: role,
    });
  }

  for (const dept of DEPARTMENTS) {
    await prisma.department.upsert({
      where: { name: dept.name },
      update: { description: dept.description },
      create: dept,
    });
  }

  for (const name of LEAD_SOURCES) {
    await prisma.leadSource.upsert({ where: { name }, update: {}, create: { name } });
  }

  for (const name of EXPENSE_CATEGORIES) {
    await prisma.expenseCategory.upsert({ where: { name }, update: {}, create: { name } });
  }

  const superRole = await prisma.role.findUnique({ where: { name: "SUPER_ADMIN" } });
  const modules = [
    "dashboard", "admins", "employees", "attendance", "payroll", "tasks",
    "crm", "crm_leads", "crm_customers", "crm_followups", "quotations",
    "offer_letters", "projects", "transactions", "expenses", "reports",
    "notifications", "settings", "profile",
  ];
  for (const mod of modules) {
    await prisma.permission.upsert({
      where: { roleId_module: { roleId: superRole.id, module: mod } },
      update: { canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true },
      create: { roleId: superRole.id, module: mod, canView: true, canCreate: true, canEdit: true, canDelete: true, canExport: true },
    });
  }

  const passwordHash = await bcrypt.hash("Admin@123", 12);

  const superUser = await prisma.user.upsert({
    where: { email: "admin@aruhomesolutions.com" },
    update: {},
    create: {
      name: "ARU Super Admin",
      email: "admin@aruhomesolutions.com",
      passwordHash,
      status: "ACTIVE",
    },
  });

  await prisma.userRole.upsert({
    where: { userId_roleId: { userId: superUser.id, roleId: superRole.id } },
    update: {},
    create: { userId: superUser.id, roleId: superRole.id },
  });

  await prisma.employee.upsert({
    where: { employeeCode: "EMP001" },
    update: {},
    create: {
      userId: superUser.id,
      employeeCode: "EMP001",
      fullName: "ARU Super Admin",
      designation: "Managing Director",
      status: "ACTIVE",
    },
  });

  console.log("Seeded 7 roles, departments, lead sources, expense categories, and Super Admin (EMP001).");
}

main()
  .catch((err) => {
    console.error("Seed error:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
