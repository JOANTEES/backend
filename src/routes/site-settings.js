// Website content edited in the admin dashboard's Site Editor and read by
// the storefront (joantee.com). Stored as one JSON document, as-is.
// Contract: admindashbaord/docs/20-site-settings-backend.md
const express = require("express");
const { Pool } = require("pg");
const { adminAuth } = require("../middleware/auth");
require("dotenv").config();

const router = express.Router();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Create the table on first use so a deploy works without a manual
// migration step. The same SQL is in database/migrations/ for reference.
let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = pool
      .query(
        `CREATE TABLE IF NOT EXISTS site_settings (
          id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          settings JSONB NOT NULL,
          updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
        );`
      )
      .catch((error) => {
        tableReady = null; // retry on the next request
        throw error;
      });
  }
  return tableReady;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// Photos are uploaded to storage by the dashboard; only links are stored here.
const isImageUrl = (v) =>
  typeof v === "string" && (v === "" || /^(https:\/\/|\/)/.test(v));

function validate(s) {
  if (
    !isObj(s) ||
    !isObj(s.siteContent) ||
    !isObj(s.footerContent) ||
    !Array.isArray(s.footerLinks) ||
    !Array.isArray(s.socialLinks) ||
    !Array.isArray(s.pages)
  ) {
    return "Invalid settings format";
  }
  const slugs = s.pages.map((p) => p?.slug);
  if (slugs.some((slug) => typeof slug !== "string" || !SLUG.test(slug))) {
    return "Every page needs a valid URL slug";
  }
  if (new Set(slugs).size !== slugs.length) {
    return "Page URL slugs must be unique";
  }
  if (s.images !== undefined) {
    if (!isObj(s.images)) return "Invalid images format";
    const { logo, ...galleries } = s.images;
    if (logo !== undefined && !isImageUrl(logo)) {
      return "The logo must be an uploaded image link";
    }
    for (const [name, list] of Object.entries(galleries)) {
      if (!Array.isArray(list)) return `Invalid ${name} format`;
      if (list.some((photo) => !isObj(photo) || !isImageUrl(photo.src) || !photo.src)) {
        return `Every photo in ${name} needs an uploaded image`;
      }
    }
  }
  return null;
}

/**
 * @swagger
 * /api/site-settings:
 *   get:
 *     summary: Website content saved in the Site Editor (public)
 *     tags: [Site Settings]
 */
router.get("/", async (req, res) => {
  try {
    await ensureTable();
    const { rows } = await pool.query(
      "SELECT settings, updated_at FROM site_settings WHERE id = 1"
    );
    res.set("Cache-Control", "public, max-age=60");
    // 200 with settings: null before the first save, never 404: the
    // dashboard reads 404 as "endpoint missing" and disables saving.
    res.json({
      success: true,
      settings: rows[0]?.settings ?? null,
      updatedAt: rows[0]?.updated_at ?? null,
    });
  } catch (error) {
    console.error("GET /site-settings failed:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to load site settings" });
  }
});

/**
 * @swagger
 * /api/site-settings:
 *   put:
 *     summary: Save website content (admin only)
 *     tags: [Site Settings]
 */
router.put("/", adminAuth, async (req, res) => {
  const settings = req.body?.settings;
  const problem = validate(settings);
  if (problem) {
    return res.status(400).json({ success: false, message: problem });
  }

  try {
    await ensureTable();
    const { rows } = await pool.query(
      `INSERT INTO site_settings (id, settings, updated_at, updated_by)
       VALUES (1, $1, NOW(), $2)
       ON CONFLICT (id) DO UPDATE
         SET settings = EXCLUDED.settings,
             updated_at = NOW(),
             updated_by = EXCLUDED.updated_by
       RETURNING settings, updated_at`,
      [JSON.stringify(settings), req.user?.id ?? null]
    );
    res.json({
      success: true,
      message: "Site settings saved",
      settings: rows[0].settings,
      updatedAt: rows[0].updated_at,
    });
  } catch (error) {
    console.error("PUT /site-settings failed:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to save site settings" });
  }
});

module.exports = router;
