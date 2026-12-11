import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { renderHtmlToPdf } from '../src/services/investigationPdfService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Patient Reports API Specification</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 12mm 14mm 12mm 14mm;
    }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      line-height: 1.45;
      font-size: 10pt;
      margin: 0;
      padding: 0;
    }
    .header-bar {
      border-bottom: 2.5px solid #0b2956;
      padding-bottom: 10px;
      margin-bottom: 14px;
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
    }
    .hospital-title {
      font-size: 16pt;
      font-weight: 800;
      color: #0b2956;
      letter-spacing: -0.02em;
    }
    .hospital-subtitle {
      font-size: 8.5pt;
      color: #475569;
      margin-top: 1px;
    }
    .doc-meta {
      text-align: right;
      font-size: 8pt;
      color: #64748b;
    }
    .badge {
      display: inline-block;
      padding: 2.5px 7px;
      border-radius: 4px;
      font-size: 7.5pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .badge-post { background: #dcfce7; color: #15803d; }
    .badge-get { background: #e0f2fe; color: #0369a1; }
    h1 { font-size: 13pt; color: #0b2956; margin: 12px 0 6px 0; border-bottom: 1.5px solid #e2e8f0; padding-bottom: 3px; }
    h2 { font-size: 11pt; color: #1e3a8a; margin: 10px 0 4px 0; }
    p { margin: 0 0 8px 0; }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 8px 0 12px 0;
      font-size: 9pt;
    }
    th {
      background: #0b2956;
      color: #ffffff;
      text-align: left;
      padding: 6px 9px;
      font-size: 8.5pt;
      font-weight: 600;
      letter-spacing: 0.03em;
    }
    td {
      padding: 5.5px 9px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: top;
    }
    tr:nth-child(even) td {
      background: #f8fafc;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 8pt;
      background: #f1f5f9;
      color: #0f172a;
      padding: 1px 4px;
      border-radius: 3px;
      border: 1px solid #e2e8f0;
    }
    .code-block {
      background: #0f172a;
      color: #f8fafc;
      padding: 10px 12px;
      border-radius: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 7.8pt;
      line-height: 1.4;
      margin: 6px 0 10px 0;
      white-space: pre-wrap;
      word-break: break-all;
    }
    .code-comment { color: #94a3b8; }
    .code-key { color: #38bdf8; }
    .code-val { color: #fde047; }
    .info-box {
      background: #eff6ff;
      border-left: 3.5px solid #2563eb;
      padding: 8px 12px;
      border-radius: 0 5px 5px 0;
      font-size: 8.5pt;
      color: #1e3a8a;
      margin: 8px 0 12px 0;
    }
    .footer {
      margin-top: 18px;
      padding-top: 6px;
      border-top: 1px solid #cbd5e1;
      display: flex;
      justify-content: space-between;
      font-size: 7.5pt;
      color: #94a3b8;
    }
    .page-break { page-break-before: always; }
  </style>
</head>
<body>

  <div class="header-bar">
    <div>
      <div class="hospital-title">Adhiparasakthi Hospitals</div>
      <div class="hospital-subtitle">Melmaruvathur, Tamil Nadu · Electronic Medical Records System</div>
    </div>
    <div class="doc-meta">
      <div><strong>REST API SPECIFICATION</strong></div>
      <div>Endpoint: <code>/api/reports</code></div>
      <div>Version 1.0 · November 2026</div>
    </div>
  </div>

  <div class="info-box">
    <strong>Universal Report Fetch API:</strong> Retrieves patient <strong>Laboratory Investigation Charts</strong> and <strong>Discharge Summaries</strong> as PDFs or ZIP archives using UHID or IP Number. Operates without session login requirements (publicly accessible across CORS from any web, mobile, or hospital HIS client).
  </div>

  <h1>1. API Endpoints Summary</h1>
  <table>
    <thead>
      <tr>
        <th style="width: 16%;">Method</th>
        <th style="width: 32%;">Path</th>
        <th>Description</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><span class="badge badge-get">GET</span> <span class="badge badge-post">POST</span></td>
        <td><code>/api/reports</code></td>
        <td>Query patient reports metadata, direct download links, or full base64 PDF payloads.</td>
      </tr>
      <tr>
        <td><span class="badge badge-get">GET</span></td>
        <td><code>/api/reports/download</code></td>
        <td>Direct file streaming endpoint (<code>type=lab</code>, <code>type=summary</code>, or <code>type=zip</code>).</td>
      </tr>
      <tr>
        <td><span class="badge badge-get">GET</span></td>
        <td><code>/api/reports/status</code></td>
        <td>Service health and automated background discharge check scheduler status.</td>
      </tr>
    </tbody>
  </table>

  <h1>2. Request Parameters</h1>
  <table>
    <thead>
      <tr>
        <th style="width: 22%;">Parameter</th>
        <th style="width: 14%;">Type</th>
        <th style="width: 14%;">Required</th>
        <th>Details & Usage</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><code>uhid</code> / <code>regNo</code></td>
        <td>String</td>
        <td>Conditional*</td>
        <td>Patient Registration Number / UHID (e.g. <code>6213746</code>). Resolves patient stay and documents.</td>
      </tr>
      <tr>
        <td><code>ipnumber</code> / <code>ipNo</code></td>
        <td>String</td>
        <td>Conditional*</td>
        <td>Inpatient Admission Number (e.g. <code>IP07034897</code>). Direct stay identifier.</td>
      </tr>
      <tr>
        <td><code>lab</code></td>
        <td>Boolean</td>
        <td>Optional</td>
        <td>Include Lab Investigation PDF (<code>true</code> / <code>false</code>). Defaults to <code>true</code>.</td>
      </tr>
      <tr>
        <td><code>summary</code></td>
        <td>Boolean</td>
        <td>Optional</td>
        <td>Include Discharge Summary PDF (<code>true</code> / <code>false</code>). Defaults to <code>true</code>.</td>
      </tr>
      <tr>
        <td><code>fromDate</code> / <code>from</code></td>
        <td>String</td>
        <td>Optional</td>
        <td>Stay date window start (<code>YYYY-MM-DD</code> or <code>DD-MM-YYYY</code>). Disambiguates multiple stays.</td>
      </tr>
      <tr>
        <td><code>toDate</code> / <code>to</code></td>
        <td>String</td>
        <td>Optional</td>
        <td>Stay date window end (<code>YYYY-MM-DD</code> or <code>DD-MM-YYYY</code>).</td>
      </tr>
      <tr>
        <td><code>download</code> / <code>direct</code></td>
        <td>Boolean</td>
        <td>Optional</td>
        <td>If <code>true</code>, directly streams binary file (PDF if single, ZIP if both) instead of JSON.</td>
      </tr>
      <tr>
        <td><code>format</code></td>
        <td>String</td>
        <td>Optional</td>
        <td>Explicit response format: <code>json</code> (default), <code>pdf</code>, or <code>zip</code>.</td>
      </tr>
      <tr>
        <td><code>base64</code></td>
        <td>Boolean</td>
        <td>Optional</td>
        <td>If <code>true</code>, embeds complete base64-encoded PDF strings inside the JSON response.</td>
      </tr>
    </tbody>
  </table>
  <p style="font-size: 8pt; color: #64748b; margin-top:-6px;">* At least one of <code>uhid</code> or <code>ipnumber</code> must be supplied.</p>

  <h1>3. Behavior Matrix</h1>
  <table>
    <thead>
      <tr>
        <th style="width: 22%;">Request Flags</th>
        <th style="width: 38%;">JSON Mode (Default)</th>
        <th>Direct Download (<code>download=true</code>)</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><strong>Both True</strong><br><code>lab=true&summary=true</code></td>
        <td>Returns URLs for Lab PDF, Summary PDF, and combined ZIP download link.</td>
        <td>Streams combined <strong>ZIP archive</strong> containing both PDFs (<code>Reports-&lt;IP&gt;.zip</code>).</td>
      </tr>
      <tr>
        <td><strong>Lab Only</strong><br><code>lab=true&summary=false</code></td>
        <td>Returns Lab report status, filename, and direct download URL.</td>
        <td>Streams <strong>Lab PDF</strong> directly (<code>Lab-Report-&lt;IP&gt;.pdf</code>).</td>
      </tr>
      <tr>
        <td><strong>Summary Only</strong><br><code>lab=false&summary=true</code></td>
        <td>Returns Summary report status, filename, and direct download URL.</td>
        <td>Streams <strong>Discharge Summary PDF</strong> directly (<code>Discharge-Summary-&lt;IP&gt;.pdf</code>).</td>
      </tr>
    </tbody>
  </table>

  <div class="page-break"></div>

  <h1>4. JSON Response Specification</h1>
  <div class="code-block">{
  <span class="code-key">"ok"</span>: <span class="code-val">true</span>,
  <span class="code-key">"patient"</span>: {
    <span class="code-key">"uhid"</span>: <span class="code-val">"6213746"</span>,
    <span class="code-key">"ipNo"</span>: <span class="code-val">"IP07034897"</span>,
    <span class="code-key">"name"</span>: <span class="code-val">"Mrs.SAGUNTHALA"</span>,
    <span class="code-key">"gender"</span>: <span class="code-val">"FEMALE"</span>,
    <span class="code-key">"age"</span>: <span class="code-val">"60 Y"</span>,
    <span class="code-key">"admissionDate"</span>: <span class="code-val">"09-11-2026 01:22"</span>,
    <span class="code-key">"dischargeDate"</span>: <span class="code-val">"10-11-2026 05:48"</span>,
    <span class="code-key">"date"</span>: <span class="code-val">"2026-11-10"</span>,
    <span class="code-key">"doctor"</span>: <span class="code-val">"SWETHA"</span>,
    <span class="code-key">"department"</span>: <span class="code-val">"GENERAL SURGERY"</span>,
    <span class="code-key">"ward"</span>: <span class="code-val">"FEMALE SURGICAL WARD"</span>,
    <span class="code-key">"bedNo"</span>: <span class="code-val">"229"</span>
  },
  <span class="code-key">"reports"</span>: {
    <span class="code-key">"lab"</span>: {
      <span class="code-key">"requested"</span>: <span class="code-val">true</span>,
      <span class="code-key">"available"</span>: <span class="code-val">true</span>,
      <span class="code-key">"name"</span>: <span class="code-val">"Lab-Report-IP07034897.pdf"</span>,
      <span class="code-key">"mimeType"</span>: <span class="code-val">"application/pdf"</span>,
      <span class="code-key">"downloadUrl"</span>: <span class="code-val">"http://emr-host:2003/api/reports/download?type=lab&ipnumber=IP07034897&date=2026-11-10"</span>
    },
    <span class="code-key">"summary"</span>: {
      <span class="code-key">"requested"</span>: <span class="code-val">true</span>,
      <span class="code-key">"available"</span>: <span class="code-val">true</span>,
      <span class="code-key">"name"</span>: <span class="code-val">"Discharge-Summary-IP07034897.pdf"</span>,
      <span class="code-key">"mimeType"</span>: <span class="code-val">"application/pdf"</span>,
      <span class="code-key">"downloadUrl"</span>: <span class="code-val">"http://emr-host:2003/api/reports/download?type=summary&ipnumber=IP07034897&date=2026-11-10"</span>
    },
    <span class="code-key">"zip"</span>: {
      <span class="code-key">"available"</span>: <span class="code-val">true</span>,
      <span class="code-key">"name"</span>: <span class="code-val">"Reports-IP07034897.zip"</span>,
      <span class="code-key">"mimeType"</span>: <span class="code-val">"application/zip"</span>,
      <span class="code-key">"downloadUrl"</span>: <span class="code-val">"http://emr-host:2003/api/reports/download?type=zip&ipnumber=IP07034897&date=2026-11-10"</span>
    }
  },
  <span class="code-key">"downloadAllUrl"</span>: <span class="code-val">"http://emr-host:2003/api/reports/download?type=zip&ipnumber=IP07034897&date=2026-11-10"</span>
}</div>

  <h1>5. Integration Examples</h1>
  <h2>A. cURL (Command Line)</h2>
  <div class="code-block"><span class="code-comment"># 1. Fetch JSON with download URLs by UHID:</span>
curl "http://localhost:2003/api/reports?uhid=6213746&lab=true&summary=true"

<span class="code-comment"># 2. Directly download ZIP containing both PDFs:</span>
curl -OJ "http://localhost:2003/api/reports?uhid=6213746&lab=true&summary=true&download=true"

<span class="code-comment"># 3. Directly download Lab PDF only:</span>
curl -OJ "http://localhost:2003/api/reports?ipnumber=IP07034897&lab=true&summary=false&download=true"

<span class="code-comment"># 4. POST request with Base64 included:</span>
curl -X POST "http://localhost:2003/api/reports" \\
  -H "Content-Type: application/json" \\
  -d '{"uhid": "6213746", "lab": true, "summary": true, "base64": true}'</div>

  <h2>B. JavaScript / Fetch Client</h2>
  <div class="code-block"><span class="code-comment">// Fetch reports programmatically via JavaScript fetch</span>
<span class="code-key">const</span> res = <span class="code-key">await</span> fetch(<span class="code-val">"http://localhost:2003/api/reports?uhid=6213746"</span>);
<span class="code-key">const</span> data = <span class="code-key">await</span> res.json();
<span class="code-key">if</span> (data.ok) {
  console.log(<span class="code-val">"Patient:"</span>, data.patient.name, <span class="code-val">"Stay:"</span>, data.patient.ipNo);
  <span class="code-key">if</span> (data.reports.lab?.available) window.open(data.reports.lab.downloadUrl);
  <span class="code-key">if</span> (data.reports.summary?.available) window.open(data.reports.summary.downloadUrl);
}</div>

  <div class="footer">
    <span>Adhiparasakthi Hospitals · Hospital EMR Investigation Reports API</span>
    <span>Confidential & Proprietary · Healthcare Integration Document</span>
  </div>

</body>
</html>`;

async function main() {
  const outPath = path.resolve(__dirname, '../../Patient_Reports_API_Specification.pdf');
  console.log('Rendering PDF to:', outPath);
  await renderHtmlToPdf(html, outPath);
  console.log('PDF rendered successfully! Size:', fs.statSync(outPath).size, 'bytes');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

