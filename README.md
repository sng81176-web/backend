# ARU Home Solutions CRM & ERP — Backend

Production Node.js + Express + **PostgreSQL + Prisma ORM** backend for the **ARU Home Solutions** CRM & ERP (`admin-web`).

## 1. Installation & Setup

```powershell
cd admin-web/backend
npm install
```

Configure `backend/.env` (see `.env.example`):

````env
PORT=5001
NODE_ENV=development
ADMIN_WEB_URL=http://localhost:5174
DATABASE_URL="postgresql://postgres:YOUR_PASSWORD@localhost:5432/aru_crm?schema=public"
DIRECT_URL="postgresql://postgres:YOUR_PASSWORD@localhost:5432/aru_crm?schema=public"
JWT_SECRET=your_strong_access_secret
JWT_REFRESH_SECRET=your_strong_refresh_secret
Push the 28-table schema and seed default roles & Super Admin:

```powershell
npm run prisma:generate
npm run prisma:push
npm run prisma:seed
npm start
````

### Default Super Admin Credentials

- **Email:** `admin@aruhomesolutions.com`
- **Password:** `Admin@123`

## 2. Database Schema (28 Normalized PostgreSQL Tables)

Defined in `prisma/schema.prisma`:

- **Auth & RBAC:** `users`, `roles`, `permissions`, `user_roles`, `audit_logs`, `notifications`
- **HR & Attendance:** `departments`, `employees`, `attendance`, `attendance_corrections`
- **CRM & Leads:** `lead_sources`, `leads`, `lead_activities`, `customers`, `customer_activities`
- **Quotations:** `quotations`, `quotation_items`, `quotation_history`
- **Projects & Tasks:** `projects`, `project_members`, `project_milestones`, `project_documents`, `tasks`, `task_assignments`, `task_comments`
- **Finance:** `expense_categories`, `expenses`, `transactions`

## 3. REST API Endpoints

- **Auth (`/api/auth`):** `POST /login`, `POST /refresh`, `POST /logout`, `GET /me`, `POST /forgot-password`, `POST /reset-password`
- **Admin (`/api/admin`):** `GET/POST /users`, `PATCH /users/:id/status`, `GET /roles`, `PUT /roles/:roleId/permissions`, `GET /audit-logs`
- **HR & Attendance (`/api`):** `GET/POST /employees`, `PUT/DELETE /employees/:id`, `GET/POST /departments`, `POST /attendance/check-in`, `POST /attendance/check-out`, `GET /attendance/admin/daily-list`, `GET/POST/PATCH /attendance/corrections`
- **CRM (`/api/crm` & `/api`):** `GET/POST /leads`, `PUT/DELETE /leads/:id`, `POST /leads/:id/convert-to-client`, `POST /leads/:id/activities`, `GET/POST /follow-ups`, `PATCH /follow-ups/:id/status`, `GET/POST /consultations`, `GET/POST /customers` (`/clients`), `POST /customers/:id/activities`
- **Projects & Tasks (`/api`):** `GET/POST /projects`, `POST /projects/:id/milestones`, `POST /projects/:id/documents`, `GET/POST /tasks`, `PATCH /tasks/:id/status`, `POST /tasks/:id/comments`
- **Finance (`/api`):** `GET/POST /quotations`, `PATCH /quotations/:id/status`, `POST /quotations/:id/convert-to-project`, `DELETE /quotations/:id`, `GET/POST /transactions`, `GET /transactions/summary`, `GET/POST /expenses`, `GET /payroll`
- **Dashboard & Reports (`/api`):** `GET /dashboard/stats`, `GET /reports/summary`, `GET /notifications`

## 4. Deployment

1. Provision PostgreSQL (e.g., Supabase) and set `DATABASE_URL` + `DIRECT_URL` in production env.
2. Run `npx prisma migrate deploy` and `npm run prisma:seed`.
3. Deploy `backend` on Render/Railway with `npm start` and set `ADMIN_WEB_URL` to your Vercel frontend URL.
