import dotenv from 'dotenv';

dotenv.config();

const rawWatiToken = String(process.env.WATI_ACCESS_TOKEN || '').trim();
const watiAccessToken = rawWatiToken && !/^Bearer\s+/i.test(rawWatiToken) ? `Bearer ${rawWatiToken}` : rawWatiToken;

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
    // WATI API base URL — either direct tenant URL (https://live-mt-server.wati.io/123456)
    // or APIMAN gateway route (https://apiman.mapims.edu.in/wati/<APPNAME>).
    endpoint: String(process.env.API_ENDPOINT || '').trim().replace(/\/+$/, ''),
    // Full "Bearer <token-or-app-password>" header value.
    accessToken: watiAccessToken,
    templateId: process.env.WATI_TEMPLATE_ID || 'investigation',
  },
  groq: {
    apiKey: String(process.env.GROQ_API_KEY || process.env.GROQ_API || '').trim(),
    endpoint: String(process.env.GROQ_API_ENDPOINT || 'https://api.groq.com/openai/v1').trim().replace(/\/+$/, ''),
  },
  gemini: {
    apiKey: String(process.env.GEMINI_API_KEY || '').trim(),
    endpoint: String(process.env.GEMINI_API_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta').trim().replace(/\/+$/, ''),
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  },
};
