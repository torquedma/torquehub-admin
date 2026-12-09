// upload-photo - ADMIN photo upload to Supabase Storage.
// PHOTO-SEC (Chief 1 88462 §1; Chief 2 88460 §3): diagnostics are emitted ONLY through diag(), which accepts a fixed
// event code and an allowlisted set of fields whose values are reduced to booleans, integers or fixed enums. No image
// input, credential (or fragment), storage response body, upstream status text, exception message or stack is ever
// logged or returned. Returned error messages are fixed strings. Auth, ADMIN_EMAILS allowlist, exact-byte handling,
// storage destination and collision refusal (x-upsert only on body upsert === true) are unchanged.

const DIAG_FIELDS = {
  urlSet: "bool", keySet: "bool", bucketDefault: "bool",
  source: "enum", contentClass: "enum", bytes: "int", status: "int",
  upsertRequested: "bool", filenameGiven: "bool", collision: "bool", errClass: "enum"
};
const DIAG_ENUMS = {
  source: ["data", "external", "skipped"],
  contentClass: ["jpeg", "png", "webp", "gif", "other"],
  errClass: ["TypeError", "SyntaxError", "RangeError", "AbortError", "Other"]
};

function diag(code, fields) {
  const out = {};
  if (fields) {
    for (const k of Object.keys(DIAG_FIELDS)) {
      if (!(k in fields)) continue;
      const v = fields[k], t = DIAG_FIELDS[k];
      if (t === "bool") out[k] = v === true;
      else if (t === "int") out[k] = Number.isSafeInteger(v) ? v : -1;
      else out[k] = DIAG_ENUMS[k].includes(v) ? v : DIAG_ENUMS[k][DIAG_ENUMS[k].length - 1];
    }
  }
  console.log("[upload-photo]", code, JSON.stringify(out));
}

function contentClassOf(ct) {
  const s = String(ct || "").toLowerCase();
  if (s.includes("png")) return "png";
  if (s.includes("webp")) return "webp";
  if (s.includes("gif")) return "gif";
  if (s.includes("jpeg") || s.includes("jpg")) return "jpeg";
  return "other";
}

function errClassOf(err) {
  const n = err && err.name;
  return DIAG_ENUMS.errClass.includes(n) ? n : "Other";
}

function json(statusCode, obj) {
  return { statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) };
}

// Storage collision detection reads the response body ONLY to classify it; the body is never logged or returned.
function isCollision(status, bodyText) {
  if (status === 409) return true;
  try {
    const j = JSON.parse(bodyText);
    return !!j && (String(j.statusCode) === "409" || j.error === "Duplicate");
  } catch (_) {
    return false;
  }
}

exports.handler = async function (event) {
  try {
    // 1. Method gate
    if (event.httpMethod !== "POST") {
      return json(405, { error: "Method not allowed" });
    }

    // 2. Service-role key early check (needed for token verify below)
    const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!svcKey) {
      return json(500, { error: "Server misconfiguration" });
    }

    // 3. Extract bearer token
    const authHeader = (event.headers && event.headers["authorization"]) || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) {
      return json(401, { error: "Missing Authorization header" });
    }

    // 4. Verify token with Supabase
    let userEmail;
    try {
      const userRes = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
        headers: {
          "apikey": svcKey,
          "Authorization": "Bearer " + token,
        },
        redirect: "error", // PHOTO-SEC-R1: never follow a redirect with the service key attached
      });
      if (!userRes.ok) {
        return json(401, { error: "Invalid or expired session" });
      }
      const userData = await userRes.json();
      if (!userData || !userData.email) {
        return json(401, { error: "Invalid or expired session" });
      }
      userEmail = userData.email.toLowerCase().trim();
    } catch (err) {
      diag("AUTH_CHECK_FAILED", { errClass: errClassOf(err) });
      return json(401, { error: "Auth check failed" });
    }

    // 5. ADMIN_EMAILS allowlist — fail closed
    const adminEmails = (process.env.ADMIN_EMAILS || "").split(",").map(e => e.toLowerCase().trim()).filter(Boolean);
    if (adminEmails.length === 0) {
      return json(403, { error: "Forbidden" });
    }
    if (!adminEmails.includes(userEmail)) {
      return json(403, { error: "Forbidden" });
    }

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || "vehicle-photos";

    diag("ENV_CHECK", { urlSet: !!SUPABASE_URL, keySet: !!SUPABASE_SERVICE_ROLE_KEY, bucketDefault: !process.env.SUPABASE_BUCKET });

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return json(500, { error: "Missing Supabase environment variables" });
    }

    const { imageUrl, dealerSlug, stockNum, index, filename, upsert } = JSON.parse(event.body || "{}");

    diag("REQUEST", { upsertRequested: upsert === true, filenameGiven: filename !== undefined && filename !== null });

    if (!imageUrl || !dealerSlug || !stockNum) {
      return json(400, { error: "Missing required fields" });
    }

    const safeDealer = String(dealerSlug).toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const safeStock = String(stockNum).replace(/[^a-z0-9-]/gi, "-");
    // Prefer collision-proof client-generated `filename` base (sanitized). Falls back to
    // legacy numeric `index` slot only for browser tabs open at deploy time — new callers
    // pass `filename` and never `index`.
    let safeFilename = "";
    if (filename !== undefined && filename !== null) {
      safeFilename = String(filename).replace(/[^a-z0-9-]/gi, "-").slice(0, 40);
      if (!safeFilename) {
        return json(400, { error: "filename empty after sanitization" });
      }
    }
    const safeIndex = Number.isFinite(Number(index)) ? Number(index) : 0;
    const pathBase = safeFilename || String(safeIndex);

    let contentType = "image/jpeg";
    let ext = "jpg";
    let bodyBytes;

    if (imageUrl.startsWith("data:")) {
      const match = imageUrl.match(/^data:(.*?);base64,(.*)$/);
      if (!match) {
        return json(400, { error: "Invalid data URL" });
      }

      contentType = match[1] || "image/jpeg";
      const base64Data = match[2];

      if (contentType.includes("png")) ext = "png";
      else if (contentType.includes("webp")) ext = "webp";
      else if (contentType.includes("gif")) ext = "gif";
      else ext = "jpg";

      bodyBytes = Buffer.from(base64Data, "base64");
      diag("SOURCE", { source: "data", contentClass: contentClassOf(contentType), bytes: bodyBytes.length });
    } else {
      if (imageUrl.includes(".supabase.co/storage/")) {
        diag("SOURCE", { source: "skipped" });
        return json(200, { url: imageUrl, skipped: true });
      }

      const imageResp = await fetch(imageUrl);
      diag("FETCH_STATUS", { source: "external", status: imageResp.status });

      if (!imageResp.ok) {
        return json(400, { error: `Failed to fetch source image: ${imageResp.status}` });
      }

      contentType = imageResp.headers.get("content-type") || "image/jpeg";

      if (contentType.includes("png")) ext = "png";
      else if (contentType.includes("webp")) ext = "webp";
      else if (contentType.includes("gif")) ext = "gif";
      else ext = "jpg";

      const arrayBuffer = await imageResp.arrayBuffer();
      bodyBytes = Buffer.from(arrayBuffer);
      diag("SOURCE", { source: "external", contentClass: contentClassOf(contentType), bytes: bodyBytes.length });
    }

    const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB — compressed uploads (1200px/0.82 JPEG) are well under this
    if (bodyBytes.length > MAX_UPLOAD_BYTES) {
      return json(413, {
        error: `Image too large (${(bodyBytes.length / 1024 / 1024).toFixed(1)} MB). Images must be compressed before upload (max 2 MB).`
      });
    }

    const path = `${safeDealer}/${safeStock}/${pathBase}.${ext}`;
    const uploadUrl = `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${path}`;

    // x-upsert is opt-in: caller must set body { upsert: true }. Default is fail-fast on
    // collision so a naming bug can never silently overwrite existing bytes.
    const uploadHeaders = {
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      "Content-Type": contentType
    };
    if (upsert === true) uploadHeaders["x-upsert"] = "true";

    const uploadResp = await fetch(uploadUrl, {
      method: "POST",
      headers: uploadHeaders,
      body: bodyBytes,
      redirect: "error" // PHOTO-SEC-R1: a redirected storage POST is refused (rejects -> fixed 500), never re-sent elsewhere
    });

    if (!uploadResp.ok) {
      let bodyText = "";
      try { bodyText = await uploadResp.text(); } catch (_) { bodyText = ""; }
      const collision = isCollision(uploadResp.status, bodyText);
      bodyText = "";
      diag("UPLOAD_REFUSED", { status: uploadResp.status, collision });
      return json(500, { error: collision ? "Upload refused: a photo with this name already exists" : "Storage upload failed" });
    }

    // PHOTO-SEC5: the successful storage response body is consumed (as the predecessor did). If reading it fails, the
    // predecessor's HTTP 500 disposition is preserved with a fixed classification. The object may or may not have been
    // created: no retry, no overwrite, no delete, and no claim either way.
    try {
      await uploadResp.text();
    } catch (err) {
      diag("UPLOAD_RESPONSE_UNREADABLE", { status: uploadResp.status, errClass: errClassOf(err) });
      return json(500, { error: "Storage response unreadable; upload outcome unknown" });
    }
    diag("UPLOAD_OK", { status: uploadResp.status, bytes: bodyBytes.length });
    const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${path}`;

    return json(200, { url: publicUrl, path });
  } catch (err) {
    diag("CAUGHT_ERROR", { errClass: errClassOf(err) });
    return json(500, { error: "Internal error" });
  }
};
