// Reports what uses Supabase Storage and removes files the app no longer needs.
//
//   node --env-file=.env.local scripts/storage-cleanup.mjs            (report only)
//   node --env-file=.env.local scripts/storage-cleanup.mjs --delete   (delete permanently)
//
// Deletes: every business card except the newest one of each account, and fax
// documents older than 24 hours. Gmail files are only reported, because e-mails
// that were already sent link to them.

const shouldDelete = process.argv.includes("--delete");
const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 1000;

const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "")
  .trim()
  .replace(/\/$/, "");
const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "").trim();
const bucket = (process.env.SUPABASE_STORAGE_BUCKET || "fax-assets").trim().toLowerCase();

if (!url || !key) {
  console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  process.exit(1);
}

async function request(method, path, body) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} (${response.status}): ${await response.text()}`);
  return response.json();
}

async function listFiles(prefix = "") {
  const files = [];
  const folders = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await request("POST", `/storage/v1/object/list/${bucket}`, {
      prefix,
      limit: PAGE_SIZE,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    for (const entry of page) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id) {
        files.push({ path, folder: prefix, size: entry.metadata?.size ?? 0, time: Date.parse(entry.created_at) });
      } else {
        folders.push(path);
      }
    }
    if (page.length < PAGE_SIZE) break;
  }
  // A few folders at a time, to stay well below Supabase's rate limits.
  for (let index = 0; index < folders.length; index += 5) {
    const nested = await Promise.all(folders.slice(index, index + 5).map((folder) => listFiles(folder)));
    for (const group of nested) for (const file of group) files.push(file);
  }
  return files;
}

const categoryOf = (path) => {
  if (/^accounts\/[^/]+\/cards\//.test(path) || /^[^/]+\/fax\/cards\//.test(path)) return "business cards";
  if (path.startsWith("temp-documents/") || /^[^/]+\/fax\/documents\//.test(path)) return "fax documents";
  if (/^[^/]+\/gmail\//.test(path)) return "gmail files";
  return "other";
};

const usersTable = process.env.SUPABASE_USERS_TABLE?.trim() || "users";
const users = await request("GET", `/rest/v1/${usersTable}?select=username`);
const accountsPerSegment = new Map();
for (const { username } of users) {
  const segment = username.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60) || "unknown";
  accountsPerSegment.set(segment, (accountsPerSegment.get(segment) ?? 0) + 1);
}
// The desktop fax agent downloads queued files later, so they must stay.
const queuedJobs = await request(
  "GET",
  "/rest/v1/desktop_fax_jobs?select=document_url&document_url=not.is.null&status=in.(pending,processing)",
);
const queuedUrls = new Set(queuedJobs.map((job) => job.document_url));
const isQueued = (path) => queuedUrls.has(`${url}/storage/v1/object/public/${bucket}/${path}`);

// Old card folders can hold cards of several accounts; those are left alone.
const isSharedFolder = (folder) => {
  const segment = folder.split("/")[0];
  if (segment === "accounts") return false;
  return segment === "guest" || segment === "unknown" || (accountsPerSegment.get(segment) ?? 0) > 1;
};

const files = await listFiles();
const newestCard = new Map();
for (const file of files) {
  if (categoryOf(file.path) !== "business cards") continue;
  const current = newestCard.get(file.folder);
  if (!current || file.time > current.time) newestCard.set(file.folder, file);
}

const report = {};
const obsolete = [];
for (const file of files) {
  const category = categoryOf(file.path);
  const isObsolete =
    !isQueued(file.path) &&
    (category === "business cards"
      ? !isSharedFolder(file.folder) && newestCard.get(file.folder) !== file
      : category === "fax documents" && file.time < Date.now() - DAY_MS);
  const row = (report[category] ??= { files: 0, MB: 0, "deletable files": 0, "deletable MB": 0 });
  row.files += 1;
  row.MB += file.size / 1e6;
  if (isObsolete) {
    row["deletable files"] += 1;
    row["deletable MB"] += file.size / 1e6;
    obsolete.push(file.path);
  }
}
for (const row of Object.values(report)) {
  row.MB = Number(row.MB.toFixed(1));
  row["deletable MB"] = Number(row["deletable MB"].toFixed(1));
}
console.table(report);

if (!shouldDelete) {
  for (const path of obsolete) console.log(`  ${path}`);
  console.log("Report only, nothing was deleted. Add --delete to delete the deletable files permanently.");
} else {
  for (let index = 0; index < obsolete.length; index += 500) {
    await request("DELETE", `/storage/v1/object/${bucket}`, { prefixes: obsolete.slice(index, index + 500) });
    console.log(`Deleted ${Math.min(index + 500, obsolete.length)} / ${obsolete.length}`);
  }
}
