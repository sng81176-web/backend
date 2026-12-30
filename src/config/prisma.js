const { PrismaClient } = require("@prisma/client");

const globalForPrisma = globalThis;

function isTransientConnectionError(err) {
  const msg = String(err?.message || "");
  return (
    err?.code === "P1017" ||
    err?.code === "P1001" ||
    msg.includes("Closed") ||
    msg.includes("10054") ||
    msg.includes("ECONNRESET") ||
    msg.includes("ConnectionReset") ||
    msg.includes("Server has closed the connection")
  );
}

function createPrismaClient() {
  const base = new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

  return base.$extends({
    query: {
      $allModels: {
        async $allOperations({ args, query }) {
          for (let attempt = 0; attempt <= 2; attempt++) {
            try {
              return await query(args);
            } catch (err) {
              if (isTransientConnectionError(err) && attempt < 2) {
                await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
                continue;
              }
              throw err;
            }
          }
        },
      },
    },
  });
}

const prisma = globalForPrisma.__prisma || createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.__prisma = prisma;
}

module.exports = prisma;
