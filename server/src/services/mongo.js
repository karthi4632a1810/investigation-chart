/**
 * Shared MongoDB connection. Holds report metadata (see opReportService.js) —
 * the PDFs themselves live in MinIO (storageService.js).
 */
import { MongoClient } from 'mongodb';

// Docker-internal default is "op-lab-mongo:3021" (see docker-compose.yml, which
// runs mongod on 3021 rather than the default 27017 so the internal and
// host-published ports match). This localhost fallback is only for host dev.
const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:3021';
const MONGO_DB = process.env.MONGO_DB || 'op-lab-reports';

let clientPromise = null;
let testCollectionFactory = null;

/** Test hook to run service tests without a live Mongo server. */
export function setMongoCollectionFactoryForTest(fn) {
  testCollectionFactory = fn || null;
}

async function getClient() {
  if (!clientPromise) {
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    clientPromise = client.connect().catch((error) => {
      clientPromise = null;
      throw error;
    });
  }
  return clientPromise;
}

export async function getMongoCollection(name) {
  if (testCollectionFactory) return testCollectionFactory(name);
  const client = await getClient();
  return client.db(MONGO_DB).collection(name);
}

/** The database itself, for commands (e.g. changing a TTL index — auditService.js). */
export async function getMongoDb() {
  return (await getClient()).db(MONGO_DB);
}
