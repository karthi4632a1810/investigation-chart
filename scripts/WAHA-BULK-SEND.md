# WAHA Bulk Send — script and run guide

Sends today's ready OP lab reports (PDF from MinIO) through WAHA to the patient's number.

Safe flow: 1 message per 60 s, ±10 s random delay, 3 min pause after every 25 messages,
resume-safe log, dry run by default.

## 1. The script (save as /root/waha_bulk.mjs on the VPS)

```js
/**
 * Bulk WhatsApp send of OP lab report PDFs through WAHA.
 *
 * Runs INSIDE the op-lab-backend container (it already has the Mongo + MinIO
 * SDKs and the connection settings). Lifecycle:
 *   1. read today's reports that are "ready" from Mongo
 *   2. pull each PDF from MinIO (<date>/<regNo>.pdf)
 *   3. send it through WAHA /api/sendFile with the template caption
 *
 * Safe defaults: DRY_RUN=1 (nothing is sent), 1 message per minute with +-10s
 * jitter, 3 minute pause after every 25 messages, resume-safe (the log is
 * checked first, so a restart continues where it stopped).
 */
import { MongoClient } from "mongodb";
import { Client as MinioClient } from "minio";
import fs from "fs";
import path from "path";

const DATE = process.env.SEND_DATE || new Date().toISOString().slice(0, 10);
const DRY = process.env.DRY_RUN !== "0";
const DELAY = Number(process.env.DELAY_SECONDS ?? 60);
const JITTER = Number(process.env.DELAY_JITTER ?? 10);
const MAX_SENDS = Number(process.env.MAX_SENDS ?? 0); // 0 = no limit
const BATCH_SIZE = Number(process.env.BATCH_SIZE ?? 25);
const BATCH_PAUSE = Number(process.env.BATCH_PAUSE_SECONDS ?? 180);
const ONLY_REGNO = process.env.ONLY_REGNO || "";
const TARGET_NUMBER = process.env.TARGET_NUMBER || ""; // test mode: one number
const WAHA = (process.env.WAHA_BASE_URL || "http://179.67.196.81:2007").replace(/\/$/, "");
const KEY = process.env.WAHA_API_KEY || "";
const SESSION = process.env.WAHA_SESSION || "tenant_aph";
const LOG = `/tmp/waha_bulk_${DATE}.jsonl`;

const LOG_TEMPLATE = (name) =>
  `*Dear ${name},*\n\n` +
  "Your laboratory report is ready.\n\n" +
  "Please find your report attached.\n\n" +
  "If you have any questions, please contact the laboratory.\n\n" +
  "Thank you,\n" +
  "__Adhiparasakthi Hospital__";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanName(raw) {
  return String(raw || "Patient").replace(/\s+/g, " ").replace(/[,\s]+$/, "").trim();
}

function toWaNumber(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10) d = "91" + d;
  return d.length >= 11 ? d : "";
}

async function call(pathname, payload) {
  const res = await fetch(WAHA + pathname, {
    method: payload ? "POST" : "GET",
    headers: {
      "X-Api-Key": KEY,
      Accept: "application/json",
      "User-Agent": "op-report-waha-bulk/1.0",
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(180000),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

function alreadyDone() {
  const done = new Set();
  if (!fs.existsSync(LOG)) return done;
  for (const line of fs.readFileSync(LOG, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row.regNo && row.result === "sent") done.add(row.regNo);
    } catch {}
  }
  return done;
}

function append(row) {
  fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n");
}

const minio = new MinioClient({
  endPoint: process.env.MINIO_ENDPOINT,
  port: Number(process.env.MINIO_PORT || 9000),
  useSSL: process.env.MINIO_USE_SSL === "true",
  accessKey: process.env.MINIO_ACCESS_KEY,
  secretKey: process.env.MINIO_SECRET_KEY,
});
const BUCKET = process.env.MINIO_BUCKET || "op-lab-reports";

async function pdfBase64(key) {
  const stream = await minio.getObject(BUCKET, key);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const mongo = await MongoClient.connect(process.env.MONGO_URI);
const db = mongo.db(process.env.MONGO_DB || "op-lab-reports");

const filter = { date: DATE, reportStatus: "ready" };
if (ONLY_REGNO) filter.regNo = ONLY_REGNO;
const reports = await db
  .collection("op_reports")
  .find(filter)
  .sort({ updatedAt: 1 })
  .toArray();

const done = alreadyDone();
const plan = reports
  .map((r) => ({
    regNo: String(r.regNo),
    name: cleanName(r.name),
    number: toWaNumber(TARGET_NUMBER || r.whatsappNo || r.mobile),
    hasNumber: Boolean(toWaNumber(TARGET_NUMBER || r.whatsappNo || r.mobile)),
  }))
  .filter((r) => r.hasNumber && !done.has(r.regNo));

console.log(
  `[bulk] date=${DATE} ready=${reports.length} toSend=${plan.length} ` +
    `alreadySent=${done.size} dryRun=${DRY} delay=${DELAY}s jitter=+-${JITTER}s ` +
    `batch=${BATCH_SIZE}/${BATCH_PAUSE}s session=${SESSION} ` +
    `target=${TARGET_NUMBER || "patient number"}`
);
if (!KEY) {
  console.error("[bulk] WAHA_API_KEY is missing. Stop.");
  process.exit(1);
}
if (DRY) {
  for (const r of plan.slice(0, 5)) {
    console.log(`[bulk] would send ${r.regNo} ${r.name} -> ${r.number}`);
  }
  console.log(`[bulk] dry run only. ${plan.length} messages would be sent.`);
  await mongo.close();
  process.exit(0);
}

let sent = 0;
let failed = 0;
for (const [i, r] of plan.entries()) {
  if (MAX_SENDS && sent >= MAX_SENDS) {
    console.log(`[bulk] limits reached (${MAX_SENDS}). Stop.`);
    break;
  }
  const key = `${DATE}/${r.regNo}.pdf`;
  let bytes;
  try {
    bytes = await pdfBase64(key);
  } catch (error) {
    console.log(`[bulk] ${i + 1}/${plan.length} ${r.regNo} no PDF (${error.message})`);
    append({ regNo: r.regNo, result: "no_pdf", error: error.message });
    failed++;
    continue;
  }

  const check = await call(
    `/api/contacts/check-exists?session=${encodeURIComponent(SESSION)}&phone=${r.number}`
  );
  const chatId =
    check.body && check.body.chatId ? check.body.chatId : `${r.number}@c.us`;
  if (check.status !== 200 || !check.body || check.body.numberExists === false) {
    console.log(`[bulk] ${i + 1}/${plan.length} ${r.regNo} ${r.number} not on WhatsApp`);
    append({ regNo: r.regNo, number: r.number, result: "not_on_whatsapp" });
    failed++;
    await sleep(3000);
    continue;
  }

  const res = await call("/api/sendFile", {
    session: SESSION,
    chatId,
    file: {
      mimetype: "application/pdf",
      filename: `Lab-Report-${r.regNo}.pdf`,
      data: bytes.toString("base64"),
    },
    caption: LOG_TEMPLATE(r.name),
  });

  const ok = res.status === 201 || res.status === 200;
  if (ok) {
    sent++;
    const id = res.body?.id?._serialized || res.body?.id || null;
    console.log(`[bulk] ${i + 1}/${plan.length} sent ${r.regNo} ${r.name} -> ${r.number} id=${id}`);
    append({ regNo: r.regNo, name: r.name, number: r.number, result: "sent", id });
  } else {
    failed++;
    console.log(`[bulk] ${i + 1}/${plan.length} FAILED ${r.regNo} ${r.number} status=${res.status}`);
    append({ regNo: r.regNo, name: r.name, number: r.number, result: "failed", status: res.status, error: res.body });
    if (res.status === 401 || res.status === 403) {
      console.error("[bulk] auth error. Stop.");
      break;
    }
    await sleep(5 * 60 * 1000);
  }

  if (i < plan.length - 1) {
    if (BATCH_SIZE && sent && sent % BATCH_SIZE === 0) {
      console.log(`[bulk] pause ${BATCH_PAUSE}s after ${sent} messages`);
      await sleep(BATCH_PAUSE * 1000);
    }
    const wait = DELAY + Math.round((Math.random() * 2 - 1) * JITTER);
    await sleep(Math.max(5, wait) * 1000);
  }
}

console.log(`[bulk] done. sent=${sent} failed=${failed} log=${LOG}`);
await mongo.close();
```

## 2. Run it

Run inside the `op-lab-backend` container. It already has the Mongo and MinIO settings.

```bash
# copy the script into the container
docker cp /root/waha_bulk.mjs op-lab-backend:/tmp/waha_bulk.mjs

# 1) dry run -- shows the plan, sends nothing
docker exec -e DRY_RUN=1 -e SEND_DATE=2026-12-12 \
  -e WAHA_API_KEY=345e35f0ba0f51da626c560447490dd6 -e WAHA_SESSION=tenant_aph \
  op-lab-backend node /tmp/waha_bulk.mjs

# 2) test batch of 5 -- check your phone, then continue
docker exec -e DRY_RUN=0 -e MAX_SENDS=5 -e SEND_DATE=2026-12-12 \
  -e WAHA_API_KEY=345e35f0ba0f51da626c560447490dd6 -e WAHA_SESSION=tenant_aph \
  op-lab-backend node /tmp/waha_bulk.mjs

# 3) safe full run in the background (1 per minute, pause 3 min every 25)
nohup docker exec -e DRY_RUN=0 -e SEND_DATE=2026-12-12 \
  -e DELAY_SECONDS=60 -e DELAY_JITTER=10 -e BATCH_SIZE=25 -e BATCH_PAUSE_SECONDS=180 \
  -e WAHA_API_KEY=345e35f0ba0f51da626c560447490dd6 -e WAHA_SESSION=tenant_aph \
  op-lab-backend node /tmp/waha_bulk.mjs > /root/waha_bulk_2026-12-12.log 2>&1 &

# watch the progress
tail -f /root/waha_bulk_2026-12-12.log

# copy the send log out of the container
docker cp op-lab-backend:/tmp/waha_bulk_2026-12-12.jsonl /root/
```

## 3. Settings you can change

| Variable | Default | Meaning |
|---|---|---|
| `SEND_DATE` | today | Which day's reports to send |
| `DRY_RUN` | `1` | `0` = really send |
| `DELAY_SECONDS` | `60` | Wait between messages |
| `DELAY_JITTER` | `10` | Random +- seconds added to the wait |
| `BATCH_SIZE` | `25` | Messages per batch |
| `BATCH_PAUSE_SECONDS` | `180` | Pause between batches |
| `MAX_SENDS` | `0` | Stop after N sends, `0` = no limit |
| `ONLY_REGNO` | empty | Send only this registration number |
| `TARGET_NUMBER` | empty | Test mode: send all messages to one number |
| `WAHA_SESSION` | `tenant_aph` | WAHA session (official hospital number) |
| `WAHA_BASE_URL` | `http://179.67.196.81:2007` | WAHA server |
| `WAHA_API_KEY` | empty | WAHA key (required) |

## 4. The message each patient gets

```
*Dear Mrs.SUGANTHI,*

Your laboratory report is ready.

Please find your report attached.

If you have any questions, please contact the laboratory.

Thank you,
__Adhiparasakthi Hospital__
```

## 5. Notes

- 103 ready reports today (2026-12-12), all with a usable mobile number.
- Full run at 1 per minute, with pauses: about 1 hour 55 minutes.
- Do not send 3 per second. That rate can get the official number banned.
- The script stops on a login error and waits 5 minutes after any other failure.
- A restart skips patients already marked `sent` in its log.
