import dotenv from 'dotenv';

dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || '6001', 10),
  auth: {
    username: process.env.APP_USERNAME || 'admin',
    password: process.env.APP_PASSWORD || 'admin123',
  },
  emr: {
    // Used by dischargeSummaryService.js for the ward module's endpoints
    // (GetPatdetail, pSummary.aspx), which live under a different path than the
    // lab/query-builder URLs below but on the same host.
    baseUrl: process.env.EMR_BASE_URL || 'https://emr.mapims.edu.in/BB15SE',
    loginUrl: process.env.EMR_LOGIN_URL,
    labUrlTemplate: process.env.EMR_LAB_URL_TEMPLATE,
    queryBuilderUrl: process.env.EMR_QUERY_BUILDER_URL,
    retDatatableUrl: process.env.EMR_RET_DATATABLE_URL || 'https://emr.mapims.edu.in/BB15SE/Lab/wsLabServices.asmx/RETDatatable',
    username: process.env.EMR_USERNAME,
    password: process.env.EMR_PASSWORD,
    logOpt: process.env.EMR_LOG_OPT || '2',
  },
  hospital: {
    logoPath: process.env.HOSPITAL_LOGO_PATH,
    nameEn: process.env.HOSPITAL_NAME_EN,
    nameTa: process.env.HOSPITAL_NAME_TA,
    address: process.env.HOSPITAL_ADDRESS,
  },
  wati: {
    // The tenant-specific API host, e.g. https://live-mt-server.wati.io/123456
    // (found in the WATI dashboard's API Docs page).
    endpoint: process.env.API_ENDPOINT,
    // The full "Bearer <jwt>" value from the same page — used as-is in the
    // Authorization header, not the differently-formatted WATI_API_TOKEN.
    accessToken: process.env.WATI_ACCESS_TOKEN,
    templateId: process.env.WATI_TEMPLATE_ID || 'investigation',
  },
  waha: {
    // Self-hosted WAHA failover (WhatsApp-API-Developer-Guide.pdf).
    // Uses X-Api-Key header (never Authorization: Bearer).
    baseUrl: String(process.env.WAHA_BASE_URL || 'http://179.67.196.81:2007').trim().replace(/\/+$/, ''),
    apiKey: String(process.env.WAHA_API_KEY || '').trim(),
    session: String(process.env.WAHA_SESSION || 'tenant_mapims').trim(),
    webhookSecret: String(process.env.WAHA_WEBHOOK_SECRET || '').trim(),
  },
  gemini: {
    apiKey: process.env.GEMINI_API_KEY,
    endpoint: process.env.GEMINI_API_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta',
    // Note: this key's plan currently has a 0-quota limit on Pro-tier models
    // (gemini-3.1-pro returns 429 RESOURCE_EXHAUSTED; gemini-2.5-pro is fully
    // retired for new users) — confirmed by direct testing. Flash works fine.
    // Switch back to a pro model via GEMINI_MODEL once billing/quota allows.
    model: process.env.GEMINI_MODEL || 'gemini-3.6-flash',
  },
};
