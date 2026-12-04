import bcrypt from "bcryptjs";
import { pool, closePool } from "./db";

const accounts = [
  { name: "VisionTrack Demo Admin", email: "admin@visiontrackai.site", role: "admin", password: "Admin@123" },
  { name: "VisionTrack Demo Guardian", email: "guardian@visiontrackai.site", role: "guardian", password: "User@123" },
  { name: "VisionTrack Demo Operator", email: "operator@visiontrackai.site", role: "operator", password: "Operator@123" },
] as const;

const cases = [
  {
    slug: "demo-amina",
    code: "VT-3101",
    name: "Amina Hassan",
    age: 14,
    location: "Ramses Square, Cairo",
    description: "Fictional demo record. Last seen wearing a blue jacket and carrying a canvas backpack.",
    lat: 30.0626,
    lng: 31.2461,
    priority: 5,
  },
  {
    slug: "demo-omar",
    code: "VT-3102",
    name: "Omar Nabil",
    age: 67,
    location: "Garden City, Cairo",
    description: "Fictional demo record. Last seen wearing a light shirt and dark trousers.",
    lat: 30.0318,
    lng: 31.2314,
    priority: 10,
  },
  {
    slug: "demo-mariam",
    code: "VT-3103",
    name: "Mariam Saleh",
    age: 22,
    location: "Zamalek, Cairo",
    description: "Fictional demo record. Last seen near the Nile promenade.",
    lat: 30.0612,
    lng: 31.2197,
    priority: 3,
  },
] as const;

const nodes = [
  { nodeId: "VisionBox-01", type: "fixed_box", location: "Ramses Square", lat: 30.0626, lng: 31.2461 },
  { nodeId: "VisionBox-02", type: "fixed_box", location: "Garden City Camera", lat: 30.0318, lng: 31.2314 },
  { nodeId: "VisionDrone-02", type: "drone", location: "Garden City search zone", lat: 30.0318, lng: 31.2314 },
  { nodeId: "GuardianTag-03", type: "wearable", location: "Zamalek promenade", lat: 30.0612, lng: 31.2197 },
] as const;

async function seed() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const account of accounts) {
      const passwordHash = await bcrypt.hash(account.password, 12);
      await client.query(
        `INSERT INTO users (name, email, password_hash, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING`,
        [account.name, account.email, passwordHash, account.role],
      );
    }

    const guardian = await client.query<{ id: number }>(
      "SELECT id FROM users WHERE email = $1",
      ["guardian@visiontrackai.site"],
    );
    const guardianId = guardian.rows[0]?.id;

    for (const person of cases) {
      await client.query(
        `INSERT INTO missing_persons
          (demo_slug, case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
           initial_last_seen_location, initial_last_seen_lat, initial_last_seen_lng,
           description, status, guardian_id, priority)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $5, $6, $7, $8, 'active', $9, $10)
         ON CONFLICT (demo_slug) DO UPDATE SET
          case_code = EXCLUDED.case_code,
          name = EXCLUDED.name,
          age = EXCLUDED.age,
          last_seen_location = EXCLUDED.last_seen_location,
          last_seen_lat = EXCLUDED.last_seen_lat,
          last_seen_lng = EXCLUDED.last_seen_lng,
          description = EXCLUDED.description,
          priority = EXCLUDED.priority`,
        [person.slug, person.code, person.name, person.age, person.location, person.lat, person.lng, person.description, guardianId, person.priority],
      );
    }

    for (const node of nodes) {
      await client.query(
        `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
         VALUES ($1, $2, $3, $4, $5, 'offline', NULL)
         ON CONFLICT (node_id) DO UPDATE SET
          node_type = EXCLUDED.node_type,
          location_name = EXCLUDED.location_name,
          lat = EXCLUDED.lat,
          lng = EXCLUDED.lng`,
        [node.nodeId, node.type, node.location, node.lat, node.lng],
      );
    }

    const seededCases = await client.query<{ id: number; demo_slug: string }>(
      "SELECT id, demo_slug FROM missing_persons WHERE demo_slug = ANY($1::varchar[])",
      [cases.map((person) => person.slug)],
    );
    const caseBySlug = new Map(seededCases.rows.map((person) => [person.demo_slug, person.id]));
    const demoDetections = [
      { key: "demo-alert-1", node: nodes[0].nodeId, slug: cases[0].slug, confidence: 0.87 },
      { key: "demo-alert-2", node: nodes[1].nodeId, slug: cases[1].slug, confidence: 0.73 },
    ];
    for (const [index, alert] of demoDetections.entries()) {
      const personId = caseBySlug.get(alert.slug);
      if (!personId) throw new Error(`Seed case ${alert.slug} was not created`);
      const node = nodes.find((item) => item.nodeId === alert.node)!;
      await client.query(
        `INSERT INTO detections
          (demo_key, node_id, missing_person_id, confidence_score, lat, lng, verification_status, detected_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending_review', NOW() - ($7 * INTERVAL '1 hour'))
          ON CONFLICT (demo_key) DO UPDATE SET
            node_id = EXCLUDED.node_id,
            missing_person_id = EXCLUDED.missing_person_id,
            confidence_score = EXCLUDED.confidence_score,
            lat = EXCLUDED.lat,
            lng = EXCLUDED.lng`,
        [alert.key, alert.node, personId, alert.confidence, node.lat + index * 0.001, node.lng, index + 1],
      );
    }
    await client.query("COMMIT");
    console.log("Seeded fictional demo users, cases, hardware nodes, and review alerts.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await closePool();
  }
}

seed().catch((error) => {
  console.error("Database seed failed:", error);
  process.exitCode = 1;
});
