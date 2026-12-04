import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  integer,
  index,
  jsonb,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const userRole = pgEnum("user_role", ["admin", "operator", "guardian"]);
export const missingPersonStatus = pgEnum("missing_person_status", ["active", "found"]);
export const hardwareNodeType = pgEnum("hardware_node_type", ["fixed_box", "drone", "wearable"]);
export const hardwareNodeStatus = pgEnum("hardware_node_status", ["online", "offline"]);
export const detectionReviewStatus = pgEnum("detection_review_status", [
  "pending_review",
  "confirmed",
  "dismissed",
]);

export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    email: varchar("email", { length: 255 }).notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    role: userRole("role").notNull().default("guardian"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

export const missingPersons = pgTable(
  "missing_persons",
  {
    id: serial("id").primaryKey(),
    demoSlug: varchar("demo_slug", { length: 80 }).unique(),
    caseCode: varchar("case_code", { length: 24 }).notNull().unique(),
    name: varchar("name", { length: 120 }).notNull(),
    age: integer("age").notNull(),
    lastSeenLocation: varchar("last_seen_location", { length: 255 }).notNull(),
    lastSeenLat: doublePrecision("last_seen_lat"),
    lastSeenLng: doublePrecision("last_seen_lng"),
    initialLastSeenLocation: varchar("initial_last_seen_location", { length: 255 }),
    initialLastSeenLat: doublePrecision("initial_last_seen_lat"),
    initialLastSeenLng: doublePrecision("initial_last_seen_lng"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    sightingStatus: varchar("sighting_status", { length: 24 }).notNull().default("last_known"),
    priority: integer("priority").notNull().default(0),
    description: text("description").notNull().default(""),
    photoUrl: text("photo_url"),
    facialEmbedding: jsonb("facial_embedding"),
    status: missingPersonStatus("status").notNull().default("active"),
    guardianId: integer("guardian_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

export const hardwareNodes = pgTable(
  "hardware_nodes",
  {
    id: serial("id").primaryKey(),
    nodeId: varchar("node_id", { length: 80 }).notNull().unique(),
    nodeType: hardwareNodeType("node_type").notNull(),
    locationName: varchar("location_name", { length: 160 }).notNull(),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    status: hardwareNodeStatus("status").notNull().default("offline"),
    lastSeen: timestamp("last_seen", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

export const hardwareCameraZones = pgTable(
  "hardware_camera_zones",
  {
    id: serial("id").primaryKey(),
    nodeId: varchar("node_id", { length: 80 })
      .notNull()
      .references(() => hardwareNodes.nodeId, { onDelete: "cascade" }),
    name: varchar("name", { length: 80 }).notNull(),
    zoneType: varchar("zone_type", { length: 24 }).notNull().default("restricted"),
    polygon: jsonb("polygon").$type<{ x: number; y: number }[]>().notNull(),
    loiterThresholdSeconds: integer("loiter_threshold_seconds").notNull().default(30),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("hardware_camera_zones_node_enabled_idx").on(table.nodeId, table.enabled),
  ],
);

export const visionTrackStates = pgTable("vision_track_states", {
  nodeId: varchar("node_id", { length: 80 })
    .primaryKey()
    .references(() => hardwareNodes.nodeId, { onDelete: "cascade" }),
  nextTrackNumber: integer("next_track_number").notNull().default(1),
  tracks: jsonb("tracks").$type<unknown[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const hardwareNodeHealth = pgTable("hardware_node_health", {
  nodeId: varchar("node_id", { length: 80 })
    .primaryKey()
    .references(() => hardwareNodes.nodeId, { onDelete: "cascade" }),
  deviceUptimeSeconds: integer("device_uptime_seconds"),
  reportedFrameDrops: integer("reported_frame_drops").notNull().default(0),
  framesReceived: integer("frames_received").notNull().default(0),
  framesProcessed: integer("frames_processed").notNull().default(0),
  framesSkipped: integer("frames_skipped").notNull().default(0),
  averageInferenceMs: doublePrecision("average_inference_ms"),
  onlineSince: timestamp("online_since", { withTimezone: true }),
  lastFrameAt: timestamp("last_frame_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const hardwareFaceBindings = pgTable(
  "hardware_face_bindings",
  {
    id: serial("id").primaryKey(),
    nodeId: varchar("node_id", { length: 80 })
      .notNull()
      .references(() => hardwareNodes.nodeId, { onDelete: "cascade" }),
    faceId: varchar("face_id", { length: 80 }).notNull(),
    missingPersonId: integer("missing_person_id")
      .notNull()
      .references(() => missingPersons.id, { onDelete: "cascade" }),
    createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("hardware_face_bindings_case_idx").on(table.missingPersonId),
    uniqueIndex("hardware_face_bindings_node_face_unique").on(table.nodeId, table.faceId),
  ],
);

export const caseFaceEmbeddings = pgTable(
  "case_face_embeddings",
  {
    id: serial("id").primaryKey(),
    missingPersonId: integer("missing_person_id")
      .notNull()
      .references(() => missingPersons.id, { onDelete: "cascade" }),
    encryptedEmbedding: text("encrypted_embedding").notNull(),
    modelVersion: varchar("model_version", { length: 80 }).notNull().default("opencv-zoo-sface-2021dec"),
    createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("case_face_embeddings_case_idx").on(table.missingPersonId),
  ],
);

export const faceRecognitionSettings = pgTable(
  "face_recognition_settings",
  {
    settingKey: varchar("setting_key", { length: 40 }).primaryKey(),
    similarityThreshold: doublePrecision("similarity_threshold").notNull().default(0.4),
    updatedBy: integer("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "face_recognition_threshold_range",
      sql`${table.similarityThreshold} >= 0.4 AND ${table.similarityThreshold} <= 0.85`,
    ),
  ],
);

export const detections = pgTable(
  "detections",
  {
    id: serial("id").primaryKey(),
    demoKey: varchar("demo_key", { length: 80 }).unique(),
    nodeId: varchar("node_id", { length: 80 })
      .notNull()
      .references(() => hardwareNodes.nodeId, { onDelete: "cascade" }),
    missingPersonId: integer("missing_person_id").references(() => missingPersons.id, {
      onDelete: "set null",
    }),
    detectionSource: varchar("detection_source", { length: 32 }).notNull().default("hardware"),
    trackId: varchar("track_id", { length: 32 }),
    sourceFaceId: varchar("source_face_id", { length: 80 }),
    boundingBox: jsonb("bounding_box").$type<[number, number, number, number] | null>(),
    zoneId: integer("zone_id").references(() => hardwareCameraZones.id, { onDelete: "set null" }),
    alertReason: varchar("alert_reason", { length: 32 }),
    confidenceScore: doublePrecision("confidence_score").notNull(),
    faceSimilarity: doublePrecision("face_similarity"),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    snapshotUrl: text("snapshot_url"),
    verificationStatus: detectionReviewStatus("verification_status")
      .notNull()
      .default("pending_review"),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("detections_node_track_time_idx").on(table.nodeId, table.trackId, table.detectedAt),
    index("detections_zone_track_time_idx").on(
      table.nodeId,
      table.zoneId,
      table.trackId,
      table.alertReason,
      table.detectedAt,
    ),
    uniqueIndex("detections_pending_face_match_dedupe_idx")
      .on(table.nodeId, table.missingPersonId, table.trackId)
      .where(sql`${table.detectionSource} = 'face_match' AND ${table.verificationStatus} = 'pending_review'`),
    check(
      "detections_face_similarity_range",
      sql`${table.faceSimilarity} IS NULL OR (${table.faceSimilarity} >= -1 AND ${table.faceSimilarity} <= 1)`,
    ),
  ],
);

export const trafficAnalyses = pgTable(
  "traffic_analyses",
  {
    id: serial("id").primaryKey(),
    createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
    sourceName: varchar("source_name", { length: 180 }).notNull(),
    sourceMimeType: varchar("source_mime_type", { length: 80 }).notNull(),
    videoDurationSec: doublePrecision("video_duration_sec").notNull(),
    samplingFps: doublePrecision("sampling_fps").notNull(),
    sampledFramesCount: integer("sampled_frames_count").notNull(),
    processingTimeMs: integer("processing_time_ms").notNull(),
    modelName: varchar("model_name", { length: 80 }).notNull(),
    metrics: jsonb("metrics").$type<Record<string, unknown>>().notNull(),
    frames: jsonb("frames").$type<unknown[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("traffic_analyses_created_at_idx").on(table.createdAt),
    index("traffic_analyses_created_by_idx").on(table.createdBy, table.createdAt),
  ],
);

export const trafficSignalReviews = pgTable(
  "traffic_signal_reviews",
  {
    id: serial("id").primaryKey(),
    analysisId: integer("analysis_id").notNull().references(() => trafficAnalyses.id, { onDelete: "cascade" }),
    signalIndex: integer("signal_index").notNull(),
    decision: varchar("decision", { length: 16 }).notNull(),
    note: varchar("note", { length: 500 }).notNull().default(""),
    reviewerId: integer("reviewer_id").references(() => users.id, { onDelete: "set null" }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("traffic_signal_reviews_analysis_signal_idx").on(table.analysisId, table.signalIndex, table.reviewedAt),
    index("traffic_signal_reviews_reviewer_idx").on(table.reviewerId, table.reviewedAt),
    check("traffic_signal_reviews_signal_index_nonnegative", sql`${table.signalIndex} >= 0`),
    check("traffic_signal_reviews_decision_valid", sql`${table.decision} IN ('reviewed', 'dismissed')`),
  ],
);

export const trafficSignalAssignments = pgTable(
  "traffic_signal_assignments",
  {
    id: serial("id").primaryKey(),
    analysisId: integer("analysis_id").notNull().references(() => trafficAnalyses.id, { onDelete: "cascade" }),
    signalIndex: integer("signal_index").notNull(),
    assigneeId: integer("assignee_id").references(() => users.id, { onDelete: "set null" }),
    assignedBy: integer("assigned_by").references(() => users.id, { onDelete: "set null" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("traffic_signal_assignments_analysis_signal_unique").on(table.analysisId, table.signalIndex),
    index("traffic_signal_assignments_assignee_idx").on(table.assigneeId, table.assignedAt),
    check("traffic_signal_assignments_signal_index_nonnegative", sql`${table.signalIndex} >= 0`),
  ],
);

export const trafficSignalAssignmentHistory = pgTable(
  "traffic_signal_assignment_history",
  {
    id: serial("id").primaryKey(),
    analysisId: integer("analysis_id").notNull().references(() => trafficAnalyses.id, { onDelete: "cascade" }),
    signalIndex: integer("signal_index").notNull(),
    action: varchar("action", { length: 16 }).$type<"assigned" | "unassigned">().notNull(),
    assigneeId: integer("assignee_id").references(() => users.id, { onDelete: "set null" }),
    assigneeName: varchar("assignee_name", { length: 120 }),
    assignedBy: integer("assigned_by").references(() => users.id, { onDelete: "set null" }),
    assignedByName: varchar("assigned_by_name", { length: 120 }).notNull(),
    reason: varchar("reason", { length: 300 }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("traffic_signal_assignment_history_signal_idx").on(table.analysisId, table.signalIndex, table.assignedAt, table.id),
    index("traffic_signal_assignment_history_actor_idx").on(table.assignedBy, table.assignedAt),
    index("traffic_signal_assignment_history_time_idx").on(table.assignedAt),
    check("traffic_signal_assignment_history_signal_nonnegative", sql`${table.signalIndex} >= 0`),
    check("traffic_signal_assignment_history_action_valid", sql`${table.action} IN ('assigned', 'unassigned')`),
    check(
      "traffic_signal_assignment_history_target_valid",
      sql`(${table.action} = 'assigned' AND ${table.assigneeName} IS NOT NULL) OR (${table.action} = 'unassigned' AND ${table.assigneeId} IS NULL AND ${table.assigneeName} IS NULL)`,
    ),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: serial("id").primaryKey(),
    actorUserId: integer("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    action: varchar("action", { length: 80 }).notNull(),
    entityType: varchar("entity_type", { length: 80 }).notNull(),
    entityId: varchar("entity_id", { length: 80 }),
    nodeId: varchar("node_id", { length: 80 }),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("audit_logs_entity_time_idx").on(table.entityType, table.entityId, table.createdAt),
    index("audit_logs_node_time_idx").on(table.nodeId, table.createdAt),
  ],
);

export const contactSubmissions = pgTable("contact_submissions", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  email: varchar("email", { length: 255 }).notNull(),
  message: varchar("message", { length: 2000 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const deviceAssignments = pgTable("device_assignments", {
  deviceId: varchar("device_id", { length: 16 }).primaryKey(),
  caseId: varchar("case_id", { length: 16 }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
