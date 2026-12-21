const express = require("express");
const { Pool } = require("pg");
const { adminAuth } = require("../middleware/auth");
const { publicFormLimiter } = require("../middleware/rateLimit");
const emailService = require("../utils/emailService");
require("dotenv").config();

const router = express.Router();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const STATUSES = ["new", "read", "replied", "archived"];
const LIMITS = { name: 100, email: 255, phone: 30, subject: 150, message: 5000 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Create the table on first use so a deploy works without a manual
// migration step. The same SQL is in database/migrations/ for reference.
let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = pool
      .query(
        `CREATE TABLE IF NOT EXISTS contact_messages (
          id SERIAL PRIMARY KEY,
          name VARCHAR(100) NOT NULL,
          email VARCHAR(255) NOT NULL,
          phone VARCHAR(30),
          subject VARCHAR(150),
          message TEXT NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'new'
            CHECK (status IN ('new', 'read', 'replied', 'archived')),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_contact_messages_created
          ON contact_messages (created_at DESC);`
      )
      .catch((error) => {
        tableReady = null; // retry on the next request
        throw error;
      });
  }
  return tableReady;
}

const clean = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * @swagger
 * /api/contact:
 *   post:
 *     summary: Send a message from the website contact form
 *     tags: [Contact]
 */
router.post("/", publicFormLimiter, async (req, res) => {
  try {
    // Honeypot: a hidden "website" field real visitors never fill in.
    // Pretend success so bots don't learn they were caught.
    if (clean(req.body?.website)) {
      return res.status(201).json({ success: true, message: "Message sent" });
    }

    const name = clean(req.body?.name);
    const email = clean(req.body?.email).toLowerCase();
    const phone = clean(req.body?.phone);
    const subject = clean(req.body?.subject);
    const message = clean(req.body?.message);

    const errors = [];
    if (!name) errors.push("Name is required");
    if (!email || !EMAIL_RE.test(email)) errors.push("A valid email is required");
    if (message.length < 10)
      errors.push("Message must be at least 10 characters");
    if (phone && !/^[0-9+()\-\s]{6,30}$/.test(phone))
      errors.push("Phone number looks invalid");
    for (const [field, max] of Object.entries(LIMITS)) {
      const value = { name, email, phone, subject, message }[field];
      if (value.length > max)
        errors.push(`${field} must be ${max} characters or fewer`);
    }
    if (errors.length) {
      return res
        .status(400)
        .json({ success: false, message: errors[0], errors });
    }

    await ensureTable();
    const result = await pool.query(
      `INSERT INTO contact_messages (name, email, phone, subject, message)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, created_at`,
      [name, email, phone || null, subject || null, message]
    );

    // Email alert to admins; never block or fail the visitor's request on it.
    emailService
      .sendContactMessageNotification({ name, email, phone, subject, message })
      .catch(() => {});

    return res.status(201).json({
      success: true,
      message: "Thanks! Your message has been sent. We'll get back to you soon.",
      id: result.rows[0].id,
    });
  } catch (error) {
    console.error("Error saving contact message:", error);
    return res
      .status(500)
      .json({ success: false, message: "Could not send your message. Please try again." });
  }
});

// ---- Admin inbox ---------------------------------------------------------

/**
 * @swagger
 * /api/contact/admin:
 *   get:
 *     summary: List website contact messages (admin only)
 *     tags: [Contact - Admin]
 *     security:
 *       - bearerAuth: []
 */
router.get("/admin", adminAuth, async (req, res) => {
  try {
    await ensureTable();
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const status = String(req.query.status || "all");
    const search = clean(req.query.search).slice(0, 100);

    const where = [];
    const params = [];
    if (STATUSES.includes(status)) {
      params.push(status);
      where.push(`status = $${params.length}`);
    } else if (status !== "all") {
      return res.status(400).json({ success: false, message: "Invalid status filter" });
    }
    if (search) {
      params.push(`%${search.replace(/[\\%_]/g, "\\$&")}%`);
      const p = `$${params.length}`;
      where.push(
        `(name ILIKE ${p} OR email ILIKE ${p} OR subject ILIKE ${p} OR message ILIKE ${p})`
      );
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows, total, counts] = await Promise.all([
      pool.query(
        `SELECT id, name, email, phone, subject, message, status, created_at, updated_at
         FROM contact_messages ${whereSql}
         ORDER BY created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      pool.query(`SELECT COUNT(*)::int AS count FROM contact_messages ${whereSql}`, params),
      pool.query(
        `SELECT status, COUNT(*)::int AS count FROM contact_messages GROUP BY status`
      ),
    ]);

    const byStatus = { new: 0, read: 0, replied: 0, archived: 0 };
    for (const r of counts.rows) byStatus[r.status] = r.count;

    return res.json({
      success: true,
      messages: rows.rows,
      counts: byStatus,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total.rows[0].count / limit)),
        total: total.rows[0].count,
      },
    });
  } catch (error) {
    console.error("Error fetching contact messages:", error);
    return res.status(500).json({ success: false, message: "Failed to load messages" });
  }
});

// PATCH /api/contact/admin/:id  { status }
router.patch("/admin/:id", adminAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const status = req.body?.status;
    if (isNaN(id)) return res.status(400).json({ success: false, message: "Invalid message ID" });
    if (!STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }
    await ensureTable();
    const result = await pool.query(
      `UPDATE contact_messages SET status = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 RETURNING id, status`,
      [status, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Message not found" });
    }
    return res.json({ success: true, message: "Message updated", data: result.rows[0] });
  } catch (error) {
    console.error("Error updating contact message:", error);
    return res.status(500).json({ success: false, message: "Failed to update message" });
  }
});

// DELETE /api/contact/admin/:id
router.delete("/admin/:id", adminAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ success: false, message: "Invalid message ID" });
    await ensureTable();
    const result = await pool.query("DELETE FROM contact_messages WHERE id = $1 RETURNING id", [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Message not found" });
    }
    return res.json({ success: true, message: "Message deleted" });
  } catch (error) {
    console.error("Error deleting contact message:", error);
    return res.status(500).json({ success: false, message: "Failed to delete message" });
  }
});

module.exports = router;
