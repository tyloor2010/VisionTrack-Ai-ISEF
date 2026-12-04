// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import pg from "pg";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!testDatabaseUrl)("guardian case, metric, and detection isolation", () => {
  const schema = `guardian_regression_${process.pid}_${Date.now()}`;
  const savedEnvironment = {
    DATABASE_URL: process.env["DATABASE_URL"],
    NODE_ENV: process.env["NODE_ENV"],
    SESSION_SECRET: process.env["SESSION_SECRET"],
  };
  const setupPool = new pg.Pool({ connectionString: testDatabaseUrl });
  let appPool: typeof import("./db").pool | undefined;
  let closeAppPool: (() => Promise<void>) | undefined;
  let server: Server | undefined;
  let baseUrl = "";
  let firstGuardianCookie = "";
  let secondGuardianCookie = "";
  let operatorCookie = "";
  let demoStaffCookie = "";
  let firstDetectionId = 0;
  let secondDetectionId = 0;

  beforeAll(async () => {
    const setupClient = await setupPool.connect();
    try {
      await setupClient.query(`CREATE SCHEMA "${schema}"`);
      await setupClient.query(`SET search_path TO "${schema}", public`);
      await setupClient.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        email VARCHAR(255) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'guardian',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE missing_persons (
        id SERIAL PRIMARY KEY,
        demo_slug VARCHAR(80) UNIQUE,
        case_code VARCHAR(24) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL,
        age INTEGER NOT NULL,
        last_seen_location VARCHAR(255) NOT NULL,
        last_seen_lat DOUBLE PRECISION,
        last_seen_lng DOUBLE PRECISION,
        description TEXT NOT NULL DEFAULT '',
        photo_url TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        guardian_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE hardware_nodes (
        id SERIAL PRIMARY KEY,
        node_id VARCHAR(80) NOT NULL UNIQUE,
        node_type TEXT NOT NULL DEFAULT 'fixed_box',
        location_name VARCHAR(160) NOT NULL,
        lat DOUBLE PRECISION,
        lng DOUBLE PRECISION,
        status TEXT NOT NULL DEFAULT 'offline',
        last_seen TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE hardware_camera_zones (
        id SERIAL PRIMARY KEY,
        node_id VARCHAR(80) NOT NULL REFERENCES hardware_nodes(node_id) ON DELETE CASCADE,
        name VARCHAR(80) NOT NULL,
        zone_type VARCHAR(24) NOT NULL DEFAULT 'restricted',
        polygon JSONB NOT NULL,
        loiter_threshold_seconds INTEGER NOT NULL DEFAULT 30,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE vision_track_states (
        node_id VARCHAR(80) PRIMARY KEY REFERENCES hardware_nodes(node_id) ON DELETE CASCADE,
        next_track_number INTEGER NOT NULL DEFAULT 1,
        tracks JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE hardware_node_health (
        node_id VARCHAR(80) PRIMARY KEY REFERENCES hardware_nodes(node_id) ON DELETE CASCADE,
        device_uptime_seconds INTEGER,
        reported_frame_drops INTEGER NOT NULL DEFAULT 0,
        frames_received INTEGER NOT NULL DEFAULT 0,
        frames_processed INTEGER NOT NULL DEFAULT 0,
        frames_skipped INTEGER NOT NULL DEFAULT 0,
        average_inference_ms DOUBLE PRECISION,
        online_since TIMESTAMPTZ,
        last_frame_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE detections (
        id SERIAL PRIMARY KEY,
        demo_key VARCHAR(80) UNIQUE,
        node_id VARCHAR(80) NOT NULL REFERENCES hardware_nodes(node_id) ON DELETE CASCADE,
        missing_person_id INTEGER REFERENCES missing_persons(id) ON DELETE SET NULL,
        detection_source VARCHAR(32) NOT NULL DEFAULT 'hardware',
        track_id VARCHAR(32),
        zone_id INTEGER REFERENCES hardware_camera_zones(id) ON DELETE SET NULL,
        alert_reason VARCHAR(32),
        confidence_score DOUBLE PRECISION NOT NULL,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        snapshot_url TEXT,
        verification_status TEXT NOT NULL DEFAULT 'pending_review',
        detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE audit_logs (
        id SERIAL PRIMARY KEY,
        actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        action VARCHAR(80) NOT NULL,
        entity_type VARCHAR(80) NOT NULL,
        entity_id VARCHAR(80),
        node_id VARCHAR(80),
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    } finally {
      setupClient.release();
    }

    const databaseUrl = new URL(testDatabaseUrl!);
    databaseUrl.searchParams.set("options", `-c search_path=${schema},public`);
    process.env["DATABASE_URL"] = databaseUrl.toString();
    process.env["NODE_ENV"] = "test";
    process.env["SESSION_SECRET"] = "guardian-isolation-test-secret-at-least-32-chars";

    const serverModule = await import("./index");
    const databaseModule = await import("./db");
    appPool = databaseModule.pool;
    closeAppPool = databaseModule.closePool;
    server = serverModule.app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server!.once("listening", resolve);
      server!.once("error", reject);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Test server did not bind a TCP port.");
    baseUrl = `http://127.0.0.1:${address.port}`;

    firstGuardianCookie = await registerGuardian("guardian-one@example.test", "Guardian One");
    secondGuardianCookie = await registerGuardian("guardian-two@example.test", "Guardian Two");
    await registerGuardian("operator-one@example.test", "Operator One");
    await appPool.query("UPDATE users SET role = 'operator' WHERE email = $1", [
      "operator-one@example.test",
    ]);
    operatorCookie = await login("operator-one@example.test");
    await registerGuardian("operator@visiontrackai.site", "Demo Operator");
    await appPool.query("UPDATE users SET role = 'operator' WHERE email = $1", [
      "operator@visiontrackai.site",
    ]);
    demoStaffCookie = await login("operator@visiontrackai.site");

    const firstCaseId = await createCase(firstGuardianCookie, "Case One", "Guardian One Region");
    const secondCaseId = await createCase(secondGuardianCookie, "Case Two", "Guardian Two Region");
    await appPool.query(
      `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
       VALUES
         ('guardian-test-node', 'fixed_box', 'Guardian One Camera', 30.1, 31.2, 'offline', NOW()),
         ('guardian-test-node-two', 'fixed_box', 'Guardian Two Camera', 30.2, 31.3, 'offline', NOW()),
         ('stale-detection-node', 'fixed_box', 'Old Detection Region', 31.5, 32.6, 'offline', NOW() - INTERVAL '1 hour'),
         ('VisionBox-Test-Shared', 'fixed_box', ' case shared place ', 30.3, 31.4, 'online', NOW())`,
    );
    const firstDetection = await appPool.query<{ id: number }>(
      `INSERT INTO detections (node_id, missing_person_id, confidence_score, lat, lng, verification_status)
       VALUES ('guardian-test-node', $1, 0.91, 30.1, 31.2, 'confirmed') RETURNING id`,
      [firstCaseId],
    );
    const secondDetection = await appPool.query<{ id: number }>(
      `INSERT INTO detections (node_id, missing_person_id, confidence_score, lat, lng, verification_status)
       VALUES ('guardian-test-node-two', $1, 0.88, 30.2, 31.3, 'pending_review') RETURNING id`,
      [secondCaseId],
    );
    firstDetectionId = firstDetection.rows[0]!.id;
    secondDetectionId = secondDetection.rows[0]!.id;

    await appPool.query(
      `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
       VALUES
          ('VisionBox-01', 'fixed_box', 'CASE SHARED PLACE', 31.1, 32.2, 'offline', NOW() - INTERVAL '1 hour'),
          ('VisionBox-02', 'fixed_box', ' Case Shared Place ', 31.2, 32.3, 'offline', NOW() - INTERVAL '1 hour')`,
    );
    const demoCases = await appPool.query<{ id: number; demo_slug: string | null }>(
      `INSERT INTO missing_persons
         (demo_slug, case_code, name, age, last_seen_location, status)
       VALUES
          ('fictional-demo-case', 'DEMO-CASE-1', 'Fictional Demo Case', 10, 'Case Shared Place', 'active'),
          (NULL, 'PRIVATE-CASE-1', 'Private Case', 11, ' case SHARED PLACE ', 'active')
       RETURNING id, demo_slug`,
    );
    const fictionalCase = demoCases.rows.find(
      (person) => person.demo_slug === "fictional-demo-case",
    );
    const privateCase = demoCases.rows.find((person) => person.demo_slug === null);
    if (!fictionalCase || !privateCase)
      throw new Error("Demo metrics fixture cases were not created.");

    await appPool.query(
      `INSERT INTO detections
         (demo_key, node_id, missing_person_id, confidence_score, lat, lng, verification_status, detected_at)
       VALUES
         (NULL, 'VisionBox-01', $1, 0.8, 31.1, 32.2, 'confirmed', NOW() - INTERVAL '1 minute'),
         ('fictional-demo-detection', 'VisionBox-02', NULL, 0.6, 31.1, 32.2, 'pending_review', NOW() - INTERVAL '2 minutes'),
         (NULL, 'VisionBox-01', $2, 0.2, 31.2, 32.3, 'confirmed', NOW())`,
      [fictionalCase.id, privateCase.id],
    );
    await appPool.query(
      `INSERT INTO detections
         (node_id, missing_person_id, confidence_score, lat, lng, verification_status, detected_at)
       VALUES
         ('stale-detection-node', NULL, 0.4, 31.5, 32.6, 'confirmed', NOW() - INTERVAL '25 hours')`,
    );
  }, 30_000);

  afterAll(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => (error ? reject(error) : resolve()));
      });
    }
    if (closeAppPool) await closeAppPool();
    if (schema) await setupPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await setupPool.end();
    restoreEnvironment("DATABASE_URL", savedEnvironment.DATABASE_URL);
    restoreEnvironment("NODE_ENV", savedEnvironment.NODE_ENV);
    restoreEnvironment("SESSION_SECRET", savedEnvironment.SESSION_SECRET);
  });

  it("returns only each guardian's own cases and linked alerts", async () => {
    const firstCases = await request("/api/cases", firstGuardianCookie);
    const secondCases = await request("/api/cases", secondGuardianCookie);
    expect(firstCases.status).toBe(200);
    expect(secondCases.status).toBe(200);
    expect((await firstCases.json()).cases.map((item: { name: string }) => item.name)).toEqual([
      "Case One",
    ]);
    expect((await secondCases.json()).cases.map((item: { name: string }) => item.name)).toEqual([
      "Case Two",
    ]);

    for (const cookie of [firstGuardianCookie, secondGuardianCookie]) {
      const detectionsResponse = await request("/api/detections", cookie);
      expect(detectionsResponse.status).toBe(200);
      const detections = (await detectionsResponse.json()).detections as Array<{
        id: number;
        person_name: string;
      }>;
      const expectedName = cookie === firstGuardianCookie ? "Case One" : "Case Two";
      const forbiddenId = cookie === firstGuardianCookie ? secondDetectionId : firstDetectionId;
      const expectedId = cookie === firstGuardianCookie ? firstDetectionId : secondDetectionId;
      expect(detections.map((item) => item.id)).toEqual([expectedId]);
      expect(detections.map((item) => item.person_name)).toEqual([expectedName]);
      expect(detections.some((item) => item.id === forbiddenId)).toBe(false);
    }
  });

  it("keeps case and detection metrics family-specific while sharing device counts", async () => {
    const [firstResponse, secondResponse] = await Promise.all([
      request("/api/dashboard/metrics", firstGuardianCookie),
      request("/api/dashboard/metrics", secondGuardianCookie),
    ]);
    expect([firstResponse.status, secondResponse.status]).toEqual([200, 200]);

    type Metrics = {
      active_cases: number;
      online_visionbox_nodes: number;
      total_visionbox_nodes: number;
      confirmed_detections: number;
      average_match_confidence: number | null;
      active_regions: number;
    };
    const first = (await firstResponse.json()).metrics as Metrics;
    const second = (await secondResponse.json()).metrics as Metrics;

    expect(first.active_cases).toBe(1);
    expect(first.confirmed_detections).toBe(1);
    expect(first.average_match_confidence).toBeCloseTo(0.91);
    expect(first.active_regions).toBe(2);

    expect(second.active_cases).toBe(1);
    expect(second.confirmed_detections).toBe(0);
    expect(second.average_match_confidence).toBeCloseTo(0.88);
    expect(second.active_regions).toBe(2);

    expect(first.online_visionbox_nodes).toBe(1);
    expect(first.total_visionbox_nodes).toBe(3);
    expect(second.online_visionbox_nodes).toBe(first.online_visionbox_nodes);
    expect(second.total_visionbox_nodes).toBe(first.total_visionbox_nodes);
  });

  it("lets guardians report and reopen only their own cases with matching transitions", async () => {
    const firstCase = await appPool!.query<{ id: number }>(
      "SELECT id FROM missing_persons WHERE name = 'Case One' AND status = 'active'",
    );
    const secondCase = await appPool!.query<{ id: number }>(
      "SELECT id FROM missing_persons WHERE name = 'Case Two' AND status = 'active'",
    );
    const firstCaseId = firstCase.rows[0]!.id;
    const secondCaseId = secondCase.rows[0]!.id;
    try {
      const foundResponse = await request(`/api/cases/${firstCaseId}/status`, firstGuardianCookie, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "found" }),
      });
      expect(foundResponse.status).toBe(200);
      expect((await foundResponse.json()).case).toMatchObject({
        id: firstCaseId,
        status: "found",
      });
      const [staffNotificationsResponse, guardianNotificationsResponse, demoNotificationsResponse] = await Promise.all([
        request("/api/case-notifications", operatorCookie),
        request("/api/case-notifications", firstGuardianCookie),
        request("/api/case-notifications", demoStaffCookie),
      ]);
      expect(staffNotificationsResponse.status).toBe(200);
      const foundNotifications = (await staffNotificationsResponse.json()).notifications as Array<{
        missing_person_id: number;
        case_code: string;
        person_name: string;
        created_at: string;
      }>;
      expect(foundNotifications).toHaveLength(1);
      expect(foundNotifications[0]).toMatchObject({
        missing_person_id: firstCaseId,
        case_code: expect.stringMatching(/^VT-/),
        person_name: "Case One",
      });
      expect(Number.isNaN(Date.parse(foundNotifications[0]!.created_at))).toBe(false);
      expect([guardianNotificationsResponse.status, demoNotificationsResponse.status]).toEqual([403, 403]);

      const [foundCaseResponse, firstCaseListResponse, foreignCaseResponse, unsupportedStatusResponse, repeatedResponse, staffResponse] =
        await Promise.all([
          request(`/api/cases/${firstCaseId}`, firstGuardianCookie),
          request("/api/cases", firstGuardianCookie),
          request(`/api/cases/${secondCaseId}/status`, firstGuardianCookie, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "found" }),
          }),
          request(`/api/cases/${firstCaseId}/status`, firstGuardianCookie, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "active" }),
          }),
          request(`/api/cases/${firstCaseId}/status`, firstGuardianCookie, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "found" }),
          }),
          request(`/api/cases/${secondCaseId}/status`, operatorCookie, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "found" }),
          }),
        ]);
      expect(foundCaseResponse.status).toBe(200);
      expect((await foundCaseResponse.json()).case).toMatchObject({
        id: firstCaseId,
        name: "Case One",
        status: "found",
      });
      const firstCaseList = (await firstCaseListResponse.json()).cases as Array<{
        id: number;
        status: string;
      }>;
      expect(firstCaseList).toContainEqual(expect.objectContaining({ id: firstCaseId, status: "found" }));
      expect((await request(`/api/cases/${firstCaseId}`, secondGuardianCookie)).status).toBe(404);
      expect([
        foreignCaseResponse.status,
        unsupportedStatusResponse.status,
        repeatedResponse.status,
        staffResponse.status,
      ]).toEqual([404, 400, 409, 403]);
      const notificationsAfterRejectedChanges = await request("/api/case-notifications", operatorCookie);
      expect((await notificationsAfterRejectedChanges.json()).notifications).toHaveLength(1);

      const [firstMetricsResponse, secondMetricsResponse] = await Promise.all([
        request("/api/dashboard/metrics", firstGuardianCookie),
        request("/api/dashboard/metrics", secondGuardianCookie),
      ]);
      const firstMetrics = (await firstMetricsResponse.json()).metrics as {
        active_cases: number;
        active_regions: number;
      };
      const secondMetrics = (await secondMetricsResponse.json()).metrics as {
        active_cases: number;
      };
      expect(firstMetrics.active_cases).toBe(0);
      expect(firstMetrics.active_regions).toBe(1);
      expect(secondMetrics.active_cases).toBe(1);

      const reopenResponse = await request(`/api/cases/${firstCaseId}/reopen`, firstGuardianCookie, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "active" }),
      });
      expect(reopenResponse.status).toBe(200);
      expect((await reopenResponse.json()).case).toMatchObject({
        id: firstCaseId,
        name: "Case One",
        status: "active",
      });

      const [
        reopenedCaseListResponse,
        reopenedMetricsResponse,
        foreignReopenResponse,
        repeatedReopenResponse,
        invalidReopenResponse,
        staffReopenResponse,
      ] = await Promise.all([
        request("/api/cases", firstGuardianCookie),
        request("/api/dashboard/metrics", firstGuardianCookie),
        request(`/api/cases/${secondCaseId}/reopen`, firstGuardianCookie, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "active" }),
        }),
        request(`/api/cases/${firstCaseId}/reopen`, firstGuardianCookie, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "active" }),
        }),
        request(`/api/cases/${firstCaseId}/reopen`, firstGuardianCookie, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "found" }),
        }),
        request(`/api/cases/${firstCaseId}/reopen`, operatorCookie, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "active" }),
        }),
      ]);
      const reopenedCases = (await reopenedCaseListResponse.json()).cases as Array<{
        id: number;
        status: string;
      }>;
      expect(reopenedCases).toContainEqual(expect.objectContaining({ id: firstCaseId, status: "active" }));
      const reopenedMetrics = (await reopenedMetricsResponse.json()).metrics as {
        active_cases: number;
        active_regions: number;
      };
      expect(reopenedMetrics.active_cases).toBe(1);
      expect(reopenedMetrics.active_regions).toBe(2);
      expect([
        foreignReopenResponse.status,
        repeatedReopenResponse.status,
        invalidReopenResponse.status,
        staffReopenResponse.status,
      ]).toEqual([404, 409, 400, 403]);
    } finally {
      await appPool!.query("UPDATE missing_persons SET status = 'active' WHERE id = $1", [
        firstCaseId,
      ]);
    }
  });

  it("removes a found case from its guardian's active metrics only", async () => {
    const foundCase = await appPool!.query(
      `UPDATE missing_persons
       SET status = 'found'
       WHERE name = 'Case One'
         AND guardian_id = (SELECT id FROM users WHERE email = 'guardian-one@example.test')`,
    );
    expect(foundCase.rowCount).toBe(1);

    try {
      const [firstResponse, secondResponse] = await Promise.all([
        request("/api/dashboard/metrics", firstGuardianCookie),
        request("/api/dashboard/metrics", secondGuardianCookie),
      ]);
      expect([firstResponse.status, secondResponse.status]).toEqual([200, 200]);

      const first = (await firstResponse.json()).metrics as {
        active_cases: number;
        active_regions: number;
      };
      const second = (await secondResponse.json()).metrics as {
        active_cases: number;
        active_regions: number;
      };

      // Guardian One's case region disappears; its detection region remains.
      expect(first.active_cases).toBe(0);
      expect(first.active_regions).toBe(1);

      // Resolving another family's case does not change Guardian Two's summary.
      expect(second.active_cases).toBe(1);
      expect(second.active_regions).toBe(2);
    } finally {
      await appPool!.query(
        `UPDATE missing_persons
         SET status = 'active'
         WHERE name = 'Case One'
           AND guardian_id = (SELECT id FROM users WHERE email = 'guardian-one@example.test')`,
      );
    }
  });

  it("deduplicates normalized staff regions while keeping demo metrics scoped", async () => {
    await appPool!.query(
      `UPDATE hardware_nodes SET status = 'online', last_seen = NOW()
       WHERE node_id = 'VisionBox-Test-Shared'`,
    );
    const [
      casesResponse,
      metricsResponse,
      operatorCasesResponse,
      operatorDetectionsResponse,
      operatorMetricsResponse,
    ] = await Promise.all([
      request("/api/cases", demoStaffCookie),
      request("/api/dashboard/metrics", demoStaffCookie),
      request("/api/cases", operatorCookie),
      request("/api/detections", operatorCookie),
      request("/api/dashboard/metrics", operatorCookie),
    ]);
    expect([
      casesResponse.status,
      metricsResponse.status,
      operatorCasesResponse.status,
      operatorDetectionsResponse.status,
      operatorMetricsResponse.status,
    ]).toEqual([200, 200, 200, 200, 200]);

    const demoCases = (await casesResponse.json()).cases as Array<{ name: string }>;
    expect(demoCases.map((person) => person.name)).toEqual(["Fictional Demo Case"]);
    const operatorCases = (await operatorCasesResponse.json()).cases as Array<{ name: string }>;
    expect(operatorCases.map((person) => person.name).sort()).toEqual([
      "Case One",
      "Case Two",
      "Fictional Demo Case",
      "Private Case",
    ]);
    const operatorDetections = (await operatorDetectionsResponse.json()).detections as Array<{
      person_name: string | null;
    }>;
    expect(operatorDetections).toHaveLength(6);
    expect(operatorDetections.map((detection) => detection.person_name).sort()).toEqual([
      "Case One",
      "Case Two",
      "Fictional Demo Case",
      "Private Case",
      null,
      null,
    ]);

    type Metrics = {
      active_cases: number;
      online_visionbox_nodes: number;
      total_visionbox_nodes: number;
      confirmed_detections: number;
      average_match_confidence: number | null;
      active_regions: number;
    };
    const metrics = (await metricsResponse.json()).metrics as Metrics;
    const operatorMetrics = (await operatorMetricsResponse.json()).metrics as Metrics;
    expect(metrics.active_cases).toBe(1);
    expect(metrics.confirmed_detections).toBe(1);
    expect(metrics.average_match_confidence).toBeCloseTo(0.7);
    expect(metrics.active_regions).toBe(1);

    // Regular staff metrics include guardian-owned, fictional, and private records.
    expect(operatorMetrics.active_cases).toBe(4);
    // The old alert's unique region is excluded, but its confirmation and confidence remain counted.
    expect(operatorMetrics.confirmed_detections).toBe(4);
    expect(operatorMetrics.average_match_confidence).toBeCloseTo(3.79 / 6, 5);
    // Case, detection, and online-node variants of "Case Shared Place" count once.
    expect(operatorMetrics.active_regions).toBe(5);

    // VisionBox inventory counts are shared across staff accounts.
    expect(metrics.online_visionbox_nodes).toBe(operatorMetrics.online_visionbox_nodes);
    expect(metrics.total_visionbox_nodes).toBe(operatorMetrics.total_visionbox_nodes);
    expect(metrics.online_visionbox_nodes).toBe(1);
    expect(metrics.total_visionbox_nodes).toBe(3);

    await appPool!.query(
      "UPDATE missing_persons SET last_seen_location = 'Distinct Staff Region' WHERE case_code = 'PRIVATE-CASE-1'",
    );
    try {
      await appPool!.query(
        `UPDATE hardware_nodes SET status = 'online', last_seen = NOW()
         WHERE node_id = 'VisionBox-Test-Shared'`,
      );
      const distinctResponse = await request("/api/dashboard/metrics", operatorCookie);
      expect(distinctResponse.status).toBe(200);
      const distinctMetrics = (await distinctResponse.json()).metrics as Metrics;
      expect(distinctMetrics.active_regions).toBe(operatorMetrics.active_regions + 1);
    } finally {
      await appPool!.query(
        `UPDATE missing_persons
         SET last_seen_location = ' case SHARED PLACE '
         WHERE case_code = 'PRIVATE-CASE-1'`,
      );
    }
  });

  it("excludes old detection regions but keeps old confirmations in operator metrics", async () => {
    const staleDetection = await appPool!.query<{ id: number }>(
      "SELECT id FROM detections WHERE node_id = 'stale-detection-node'",
    );
    expect(staleDetection.rowCount).toBe(1);
    const detectionId = staleDetection.rows[0]!.id;

    async function getOperatorMetrics() {
      await appPool!.query(
        `UPDATE hardware_nodes SET status = 'online', last_seen = NOW()
         WHERE node_id = 'VisionBox-Test-Shared'`,
      );
      const response = await request("/api/dashboard/metrics", operatorCookie);
      expect(response.status).toBe(200);
      return (await response.json()).metrics as {
        active_regions: number;
        confirmed_detections: number;
        average_match_confidence: number | null;
      };
    }

    const oldDetectionMetrics = await getOperatorMetrics();
    expect(oldDetectionMetrics.active_regions).toBe(5);
    expect(oldDetectionMetrics.confirmed_detections).toBe(4);
    expect(oldDetectionMetrics.average_match_confidence).toBeCloseTo(3.79 / 6, 5);

    try {
      await appPool!.query("UPDATE detections SET detected_at = NOW() WHERE id = $1", [detectionId]);
      const recentDetectionMetrics = await getOperatorMetrics();
      expect(recentDetectionMetrics.active_regions).toBe(6);
      expect(recentDetectionMetrics.confirmed_detections).toBe(oldDetectionMetrics.confirmed_detections);
      expect(recentDetectionMetrics.average_match_confidence).toBeCloseTo(
        oldDetectionMetrics.average_match_confidence!,
        8,
      );
    } finally {
      await appPool!.query(
        "UPDATE detections SET detected_at = NOW() - INTERVAL '25 hours' WHERE id = $1",
        [detectionId],
      );
    }
  });

  it("keeps private case-linked detections out of both public demo alert feeds", async () => {
    const [visionBoxResponse, hardwareResponse] = await Promise.all([
      fetch(`${baseUrl}/api/demo/visionbox-alert`),
      fetch(`${baseUrl}/api/demo/hardware-alerts`),
    ]);
    expect([visionBoxResponse.status, hardwareResponse.status]).toEqual([200, 200]);

    const visionBoxAlert = (await visionBoxResponse.json()).alert as {
      confidence_score: number;
      verification_status: string;
    } | null;
    expect(visionBoxAlert).toMatchObject({
      confidence_score: 0.8,
      verification_status: "confirmed",
    });

    const hardwareAlerts = (await hardwareResponse.json()).alerts as Array<{
      node_id: string;
      lat: number;
      lng: number;
      confidence_score: number;
    }>;
    expect(hardwareAlerts).toHaveLength(2);
    expect(hardwareAlerts.map((alert) => alert.confidence_score).sort()).toEqual([0.6, 0.8]);
    expect(hardwareAlerts.map((alert) => alert.node_id).sort()).toEqual([
      "VisionBox-01",
      "VisionBox-02",
    ]);
    expect(
      hardwareAlerts.some(
        (alert) => alert.confidence_score === 0.2 || (alert.lat === 31.2 && alert.lng === 32.3),
      ),
    ).toBe(false);
  });

  it("returns exactly the 30 newest fictional hardware alerts in descending order", async () => {
    const fictionalCase = await appPool!.query<{ id: number }>(
      "SELECT id FROM missing_persons WHERE demo_slug = 'fictional-demo-case'",
    );
    expect(fictionalCase.rowCount).toBe(1);
    const seeded = await appPool!.query<{ id: number }>(
      `INSERT INTO detections
         (demo_key, node_id, missing_person_id, confidence_score, lat, lng, verification_status, detected_at)
       SELECT 'demo-cap-' || LPAD(sequence::text, 2, '0'),
              'VisionBox-01', $1, sequence::float8 / 100,
              30.5, 31.5, 'pending_review', NOW() - sequence * INTERVAL '1 second'
       FROM generate_series(1, 36) AS sequence
       RETURNING id`,
      [fictionalCase.rows[0]!.id],
    );
    const seededIds = seeded.rows.map((row) => row.id);

    try {
      const response = await fetch(`${baseUrl}/api/demo/hardware-alerts`);
      expect(response.status).toBe(200);
      const alerts = (await response.json()).alerts as Array<{
        confidence_score: number;
        detected_at: string;
      }>;
      expect(alerts).toHaveLength(30);
      expect(alerts.map((alert) => alert.confidence_score)).toEqual(
        Array.from({ length: 30 }, (_, index) => (index + 1) / 100),
      );

      const times = alerts.map((alert) => Date.parse(alert.detected_at));
      expect(times.every((time, index) => index === 0 || time < times[index - 1]!)).toBe(true);
    } finally {
      await appPool!.query("DELETE FROM detections WHERE id = ANY($1::int[])", [seededIds]);
    }
  });

  it("keeps both detection review endpoints unavailable to guardians", async () => {
    const responses = await Promise.all([
      request(`/api/detections/${firstDetectionId}/review`, firstGuardianCookie, {
        method: "POST",
        body: JSON.stringify({ decision: "confirmed" }),
        headers: { "content-type": "application/json" },
      }),
      request(`/api/detections/${secondDetectionId}/review`, secondGuardianCookie, {
        method: "POST",
        body: JSON.stringify({ decision: "confirmed" }),
        headers: { "content-type": "application/json" },
      }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([403, 403]);

    const statuses = await appPool!.query<{ verification_status: string }>(
      "SELECT verification_status FROM detections WHERE id = ANY($1::int[]) ORDER BY id",
      [[firstDetectionId, secondDetectionId]],
    );
    expect(statuses.rows.map((row) => row.verification_status)).toEqual([
      "pending_review",
      "pending_review",
    ]);
  });

  it("hides device coordinates from guardians while preserving full staff details", async () => {
    const requests = await Promise.all([
      request("/api/nodes", firstGuardianCookie),
      request("/api/nodes", operatorCookie),
      request("/api/hardware/nodes", firstGuardianCookie),
      request("/api/hardware/nodes", operatorCookie),
    ]);
    expect(requests.map((response) => response.status)).toEqual([200, 200, 200, 200]);

    type NodeRow = {
      node_id: string;
      location_name: string;
      lat: number | null;
      lng: number | null;
    };
    const guardianNodes = (await requests[0]!.json()).nodes as NodeRow[];
    const operatorNodes = (await requests[1]!.json()).nodes as NodeRow[];
    const guardianHardwareNodes = (await requests[2]!.json()).nodes as NodeRow[];
    const operatorHardwareNodes = (await requests[3]!.json()).nodes as NodeRow[];

    const guardianNode = guardianNodes.find((node) => node.node_id === "guardian-test-node");
    const operatorNode = operatorNodes.find((node) => node.node_id === "guardian-test-node");
    const guardianHardwareNode = guardianHardwareNodes.find(
      (node) => node.node_id === "guardian-test-node",
    );
    const operatorHardwareNode = operatorHardwareNodes.find(
      (node) => node.node_id === "guardian-test-node",
    );

    expect(guardianNode).toMatchObject({ location_name: "Test location", lat: null, lng: null });
    expect(guardianHardwareNode).toMatchObject({
      location_name: "Test location",
      lat: null,
      lng: null,
    });
    expect(operatorNode).toMatchObject({ location_name: "Test location", lat: 30.1, lng: 31.2 });
    expect(operatorHardwareNode).toMatchObject({
      location_name: "Test location",
      lat: 30.1,
      lng: 31.2,
    });
  });

  it("persists camera zones for staff and keeps live overlays staff-only", async () => {
    const nodeId = "VisionBox-Zone-Test";
    await appPool!.query(
      `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng)
       VALUES ($1, 'fixed_box', 'Zone test', 30.1, 31.2)`,
      [nodeId],
    );
    try {
      const created = await request(`/api/hardware/zones/${nodeId}`, operatorCookie, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Loading bay",
          zone_type: "loiter",
          polygon: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.9 }, { x: 0.1, y: 0.9 }],
          loiter_threshold_seconds: 45,
          enabled: true,
        }),
      });
      expect(created.status).toBe(201);
      const zoneId = ((await created.json()).zone as { id: number }).id;

      const [zonesResponse, overlayResponse, guardianZonesResponse, guardianOverlayResponse] = await Promise.all([
        request(`/api/hardware/zones/${nodeId}`, operatorCookie),
        request(`/api/hardware/overlay/${nodeId}`, operatorCookie),
        request(`/api/hardware/zones/${nodeId}`, firstGuardianCookie),
        request(`/api/hardware/overlay/${nodeId}`, firstGuardianCookie),
      ]);
      expect(zonesResponse.status).toBe(200);
      expect((await zonesResponse.json()).zones).toMatchObject([
        { id: zoneId, name: "Loading bay", zone_type: "loiter", loiter_threshold_seconds: 45 },
      ]);
      expect((await overlayResponse.json()).telemetry.activeZones).toMatchObject([
        { id: zoneId, name: "Loading bay" },
      ]);
      expect(guardianZonesResponse.status).toBe(403);
      expect(guardianOverlayResponse.status).toBe(403);

      const updated = await request(`/api/hardware/zones/${nodeId}/${zoneId}`, operatorCookie, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(updated.status).toBe(200);
      expect((await updated.json()).zone.enabled).toBe(false);
      expect((await (await request(`/api/hardware/overlay/${nodeId}`, operatorCookie)).json()).telemetry.activeZones).toEqual([]);

      const deleted = await request(`/api/hardware/zones/${nodeId}/${zoneId}`, operatorCookie, { method: "DELETE" });
      expect(deleted.status).toBe(200);
      const remaining = await appPool!.query("SELECT id FROM hardware_camera_zones WHERE id = $1", [zoneId]);
      expect(remaining.rowCount).toBe(0);
    } finally {
      await appPool!.query("DELETE FROM hardware_nodes WHERE node_id = $1", [nodeId]);
    }
  });

  async function registerGuardian(email: string, name: string): Promise<string> {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, name, password: "guardian-test-password" }),
    });
    expect(response.status).toBe(201);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Guardian registration did not return a session cookie.");
    return cookie;
  }

  async function login(email: string): Promise<string> {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "guardian-test-password" }),
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Operator login did not return a session cookie.");
    return cookie;
  }

  async function createCase(
    cookie: string,
    name: string,
    lastSeenLocation: string,
  ): Promise<number> {
    const response = await request("/api/cases", cookie, {
      method: "POST",
      body: JSON.stringify({
        name,
        age: 8,
        last_seen_location: lastSeenLocation,
        description: "Integration test case",
      }),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(201);
    return (await response.json()).case.id as number;
  }

  function request(path: string, cookie: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
    });
  }
});

function restoreEnvironment(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
