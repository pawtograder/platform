import {
  DEFAULT_HID_CONFIG,
  hidConfigSchema,
  khouryCardLookupResponseSchema,
  locationsConfigSchema,
  normalizePrairieTestCheckIn,
  normalizePrairieTestUndoCheckIn,
  prairieTestCheckInResponseSchema,
  prairieTestLookupResponseSchema,
  prairieTestReservationSchema,
  prairieTestUndoCheckInResponseSchema,
  proctorCheckInRequestSchema,
  proctorLookupRequestSchema,
  proctorUndoCheckInRequestSchema,
  testingCenterLocationSchema
} from "@/lib/cbtf/schemas";

const TINY_JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAAAQ==";

describe("hidConfigSchema", () => {
  it("accepts the column default", () => {
    expect(hidConfigSchema.parse(DEFAULT_HID_CONFIG)).toEqual(DEFAULT_HID_CONFIG);
  });

  it("matches the SQL column default literally", () => {
    // Same JSON as testing_centers.hid_config DEFAULT in 20261220120000_cbtf_proctoring.sql.
    const sqlDefault = JSON.parse(
      '{"version":1,"min_length":6,"max_length":64,"max_inter_key_ms":50,"terminator":"Enter","strip_prefix":"","strip_suffix":"","debounce_ms":3000}'
    );
    expect(sqlDefault).toEqual(DEFAULT_HID_CONFIG);
  });

  it.each([
    ["unknown key", { ...DEFAULT_HID_CONFIG, extra: true }],
    ["wrong version", { ...DEFAULT_HID_CONFIG, version: 2 }],
    ["max below min", { ...DEFAULT_HID_CONFIG, min_length: 10, max_length: 8 }],
    ["non-integer length", { ...DEFAULT_HID_CONFIG, min_length: 6.5 }],
    ["bad terminator", { ...DEFAULT_HID_CONFIG, terminator: "Space" }],
    ["inter-key too small", { ...DEFAULT_HID_CONFIG, max_inter_key_ms: 1 }],
    ["prefix too long", { ...DEFAULT_HID_CONFIG, strip_prefix: "x".repeat(33) }],
    ["debounce too large", { ...DEFAULT_HID_CONFIG, debounce_ms: 60001 }],
    ["missing field", { version: 1, min_length: 6 }]
  ])("rejects %s", (_label, value) => {
    expect(hidConfigSchema.safeParse(value).success).toBe(false);
  });
});

describe("locationsConfigSchema", () => {
  it("accepts an empty list and trims entries", () => {
    expect(locationsConfigSchema.parse([])).toEqual([]);
    expect(locationsConfigSchema.parse([{ id: " loc_wvh_102 ", name: " WVH 102 " }])).toEqual([
      { id: "loc_wvh_102", name: "WVH 102" }
    ]);
  });

  it("rejects duplicate ids, blank names, unknown keys and more than 100 rooms", () => {
    expect(
      locationsConfigSchema.safeParse([
        { id: "a", name: "A" },
        { id: "a", name: "A again" }
      ]).success
    ).toBe(false);
    expect(testingCenterLocationSchema.safeParse({ id: "a", name: "  " }).success).toBe(false);
    expect(testingCenterLocationSchema.safeParse({ id: "a", name: "A", floor: 2 }).success).toBe(false);
    const many = Array.from({ length: 101 }, (_, i) => ({ id: `l${i}`, name: `Room ${i}` }));
    expect(locationsConfigSchema.safeParse(many).success).toBe(false);
  });
});

describe("khouryCardLookupResponseSchema", () => {
  const rich = {
    nuid: "001234567",
    email: "Husky.J@Northeastern.edu ",
    first_name: "Jane",
    last_name: "Husky",
    preferred_name: "Janie",
    card_status: "active",
    photo: { content_type: "image/jpeg", base64: TINY_JPEG_BASE64, updated_at: "2025-08-20T12:00:00Z" }
  };

  it("parses the rich contract example and normalizes email", () => {
    const r = khouryCardLookupResponseSchema.parse(rich);
    expect(r.email).toBe("husky.j@northeastern.edu");
    expect(r.nuid).toBe("001234567");
    expect(r.card_status).toBe("active");
    expect(r.photo?.content_type).toBe("image/jpeg");
    expect(r.photo_rejected).toBe(false);
  });

  it("parses a minimal student-lookup response with no photo or card status", () => {
    const r = khouryCardLookupResponseSchema.parse({
      nuid: 1234567,
      email: "husky.j@northeastern.edu",
      first_name: "Jane",
      last_name: "Husky"
    });
    expect(r.nuid).toBe("001234567");
    expect(r.preferred_name).toBeNull();
    expect(r.card_status).toBeNull();
    expect(r.photo).toBeNull();
    expect(r.photo_rejected).toBe(false);
  });

  it("maps an unexpected card status to unknown", () => {
    expect(khouryCardLookupResponseSchema.parse({ ...rich, card_status: "suspended" }).card_status).toBe("unknown");
  });

  it.each([
    ["unsupported type", { content_type: "image/gif", base64: TINY_JPEG_BASE64 }],
    ["data: prefix", { content_type: "image/jpeg", base64: `data:image/jpeg;base64,${TINY_JPEG_BASE64}` }],
    ["oversized", { content_type: "image/jpeg", base64: "A".repeat(800_000) }]
  ])("drops a photo that is %s and flags it", (_label, photo) => {
    const r = khouryCardLookupResponseSchema.parse({ ...rich, photo });
    expect(r.photo).toBeNull();
    expect(r.photo_rejected).toBe(true);
  });

  it("does not pass through unknown fields", () => {
    const r = khouryCardLookupResponseSchema.parse({ ...rich, card_serial: "0014829301" });
    expect(r).not.toHaveProperty("card_serial");
  });

  it.each([
    ["missing nuid", { ...rich, nuid: undefined }],
    ["10-digit nuid", { ...rich, nuid: "0012345678" }],
    ["bad email", { ...rich, email: "not-an-email" }],
    ["blank last name", { ...rich, last_name: "" }]
  ])("rejects %s", (_label, value) => {
    expect(khouryCardLookupResponseSchema.safeParse(value).success).toBe(false);
  });
});

const richReservation = {
  id: "res_991823",
  session_id: "sess_50219",
  location_id: "loc_wvh_102",
  location_name: "WVH 102",
  session_start: "2026-12-17T15:00:00Z",
  session_end: "2026-12-17T15:50:00Z",
  session_status: "scheduled",
  user_uid: "husky.j@northeastern.edu",
  user_uin: "001234567",
  user_name: "Jane Husky",
  course_short_name: "CS 2510",
  exam_uuid: "f76d939a-08a9-455b-b12d-72e48577e112",
  exam_name: "Midterm 2",
  status: "upcoming",
  is_paper_exam: false,
  checked_in_at: null,
  allowed_duration_minutes: 75,
  time_extension_perc: 50,
  seat: null,
  seat_group_name: "Quiet",
  accommodations: [{ abbreviation: "RD", name: "Reduced distraction" }],
  proctor_instructions: "Basic four-function calculator allowed; 2 sheets scratch paper.",
  can_check_in: true,
  can_undo_check_in: false,
  prairietest_session_url: "https://us.prairietest.com/pt/center/12/session/50219"
};

describe("prairieTestReservationSchema / prairieTestLookupResponseSchema", () => {
  it("parses the rich contract example", () => {
    const r = prairieTestLookupResponseSchema.parse({ reservations: [richReservation] });
    expect(r.reservations).toHaveLength(1);
    const res = r.reservations[0];
    expect(res.id).toBe("res_991823");
    expect(res.status).toBe("upcoming");
    expect(res.accommodations).toEqual([{ abbreviation: "RD", name: "Reduced distraction" }]);
    expect(res.time_extension_perc).toBe(50);
    expect(res.seat).toBeNull();
  });

  it("parses a minimal reservation, defaulting every optional field to null", () => {
    const res = prairieTestReservationSchema.parse({
      id: 991823,
      session_start: "2026-12-17T15:00:00Z",
      session_end: "2026-12-17T15:50:00Z",
      status: "upcoming",
      user_uid: "husky.j@northeastern.edu"
    });
    expect(res.id).toBe("991823");
    expect(res.user_uin).toBeNull();
    expect(res.is_paper_exam).toBeNull();
    expect(res.accommodations).toBeNull();
    expect(res.prairietest_session_url).toBeNull();
  });

  it("nulls malformed optional fields instead of failing", () => {
    const res = prairieTestReservationSchema.parse({
      ...richReservation,
      is_paper_exam: "yes",
      time_extension_perc: "fifty",
      prairietest_session_url: "javascript:alert(1)",
      accommodations: "RD"
    });
    expect(res.is_paper_exam).toBeNull();
    expect(res.time_extension_perc).toBeNull();
    expect(res.prairietest_session_url).toBeNull();
    expect(res.accommodations).toBeNull();
    expect(res.exam_name).toBe("Midterm 2");
  });

  it("maps an unknown status to unknown", () => {
    expect(prairieTestReservationSchema.parse({ ...richReservation, status: "paused" }).status).toBe("unknown");
  });

  it.each([
    ["missing id", { ...richReservation, id: undefined }],
    ["missing session_start", { ...richReservation, session_start: undefined }],
    ["non-ISO session_end", { ...richReservation, session_end: "tomorrow" }],
    ["end before start", { ...richReservation, session_end: "2026-12-17T14:00:00Z" }],
    ["missing status", { ...richReservation, status: undefined }],
    ["neither uid nor uin", { ...richReservation, user_uid: null, user_uin: undefined }]
  ])("rejects a reservation with %s", (_label, value) => {
    expect(prairieTestReservationSchema.safeParse(value).success).toBe(false);
  });

  it("fails the whole lookup when one reservation is malformed", () => {
    expect(prairieTestLookupResponseSchema.safeParse({ reservations: [richReservation, { id: "x" }] }).success).toBe(
      false
    );
    expect(prairieTestLookupResponseSchema.safeParse({}).success).toBe(false);
    expect(prairieTestLookupResponseSchema.parse({ reservations: [] }).reservations).toEqual([]);
  });
});

describe("prairieTestCheckInResponseSchema", () => {
  it("parses the rich contract example", () => {
    const parsed = prairieTestCheckInResponseSchema.parse({
      reservation: {
        id: "res_991823",
        session_id: "sess_50219",
        status: "checked_in",
        checked_in_at: "2026-12-17T14:52:10Z",
        seat: "B-14",
        is_paper_exam: false,
        can_undo_check_in: true
      },
      already_checked_in: false,
      warnings: ["Student has 50% extra time", { code: "late", message: "Arrived after start" }]
    });
    const r = normalizePrairieTestCheckIn(parsed, "res_991823");
    expect(r.reservation.seat).toBe("B-14");
    expect(r.reservation.status).toBe("checked_in");
    expect(r.reservation.can_undo_check_in).toBe(true);
    expect(r.warnings).toEqual([
      { code: null, message: "Student has 50% extra time" },
      { code: "late", message: "Arrived after start" }
    ]);
  });

  it("accepts an empty 200 body and fills id and status", () => {
    const r = normalizePrairieTestCheckIn(prairieTestCheckInResponseSchema.parse({}), "res_1");
    expect(r.reservation.id).toBe("res_1");
    expect(r.reservation.status).toBe("checked_in");
    expect(r.reservation.seat).toBeNull();
    expect(r.already_checked_in).toBe(false);
    expect(r.warnings).toEqual([]);
  });

  it("keeps a minimal reservation and drops malformed optional fields and warnings", () => {
    const r = normalizePrairieTestCheckIn(
      prairieTestCheckInResponseSchema.parse({
        reservation: { id: "res_2", status: "checked_in", seat: 14, checked_in_at: "soon" },
        already_checked_in: "no",
        warnings: [42, "ok", { message: "" }]
      }),
      "res_ignored"
    );
    expect(r.reservation.id).toBe("res_2");
    expect(r.reservation.seat).toBeNull();
    expect(r.reservation.checked_in_at).toBeNull();
    expect(r.already_checked_in).toBe(false);
    expect(r.warnings).toEqual([{ code: null, message: "ok" }]);
  });
});

describe("prairieTestUndoCheckInResponseSchema", () => {
  it("parses the contract example", () => {
    const r = normalizePrairieTestUndoCheckIn(
      prairieTestUndoCheckInResponseSchema.parse({
        reservation: { id: "res_991823", status: "upcoming", seat: null, checked_in_at: null }
      }),
      "res_991823"
    );
    expect(r.reservation).toMatchObject({ id: "res_991823", status: "upcoming", seat: null, checked_in_at: null });
  });

  it("fills id and status for a minimal body", () => {
    const r = normalizePrairieTestUndoCheckIn(prairieTestUndoCheckInResponseSchema.parse({ reservation: null }), "r9");
    expect(r.reservation.id).toBe("r9");
    expect(r.reservation.status).toBe("upcoming");
  });
});

describe("proctor request schemas", () => {
  it("accepts each lookup method with its own identifier", () => {
    expect(
      proctorLookupRequestSchema.parse({ testing_center_id: 1, method: "card_tap", card_serial: " 0014829301 " })
    ).toEqual({ testing_center_id: 1, method: "card_tap", card_serial: "0014829301" });
    expect(
      proctorLookupRequestSchema.parse({
        testing_center_id: 1,
        method: "manual_nuid",
        nuid: "123-456-7",
        manual_verification_reason: "gov_photo_id"
      })
    ).toMatchObject({ nuid: "001234567", manual_verification_reason: "gov_photo_id" });
    expect(
      proctorLookupRequestSchema.parse({
        testing_center_id: 1,
        method: "manual_email",
        email: "Husky.J@northeastern.edu",
        manual_verification_reason: "digital_husky_card",
        location_id: "loc_wvh_102"
      })
    ).toMatchObject({ email: "husky.j@northeastern.edu", location_id: "loc_wvh_102" });
  });

  it.each([
    ["card_tap without serial", { testing_center_id: 1, method: "card_tap" }],
    ["card serial on a manual lookup", { testing_center_id: 1, method: "manual_nuid", nuid: "1", card_serial: "x" }],
    ["unknown method", { testing_center_id: 1, method: "face_scan" }],
    ["non-positive center", { testing_center_id: 0, method: "card_tap", card_serial: "1" }],
    [
      "bad email",
      { testing_center_id: 1, method: "manual_email", email: "nope", manual_verification_reason: "gov_photo_id" }
    ],
    ["manual NUID without reason", { testing_center_id: 1, method: "manual_nuid", nuid: "001234567" }],
    [
      "manual email without reason",
      { testing_center_id: 1, method: "manual_email", email: "husky.j@northeastern.edu" }
    ],
    [
      "unknown reason",
      { testing_center_id: 1, method: "manual_nuid", nuid: "001234567", manual_verification_reason: "looked_honest" }
    ],
    [
      "reason on a card tap",
      { testing_center_id: 1, method: "card_tap", card_serial: "1", manual_verification_reason: "gov_photo_id" }
    ]
  ])("rejects lookup: %s", (_label, value) => {
    expect(proctorLookupRequestSchema.safeParse(value).success).toBe(false);
  });

  const checkIn = {
    testing_center_id: 3,
    reservation_id: "res_991823",
    method: "card_tap",
    client_request_id: "6f1c1c55-2b0a-4b39-9f63-8e2f9b6f7a10",
    verification_token: "eyJ2IjoxfQ.c2lnbmF0dXJl"
  };

  it("accepts a card check-in and a manual check-in with a reason", () => {
    expect(proctorCheckInRequestSchema.safeParse(checkIn).success).toBe(true);
    expect(
      proctorCheckInRequestSchema.safeParse({
        ...checkIn,
        method: "manual_nuid",
        manual_verification_reason: "gov_photo_id",
        proctor_note: "Forgot card"
      }).success
    ).toBe(true);
  });

  it.each([
    ["manual without reason", { ...checkIn, method: "manual_email" }],
    ["manual with a free-text reason", { ...checkIn, method: "manual_email", manual_verification_reason: "trust me" }],
    ["reason on a card check-in", { ...checkIn, manual_verification_reason: "gov_photo_id" }],
    ["non-uuid request id", { ...checkIn, client_request_id: "abc" }],
    ["note too long", { ...checkIn, proctor_note: "x".repeat(501) }],
    ["unknown field", { ...checkIn, card_serial: "0014829301" }],
    ["missing verification token", { ...checkIn, verification_token: undefined }],
    ["blank verification token", { ...checkIn, verification_token: "  " }],
    ["oversized verification token", { ...checkIn, verification_token: "x".repeat(4097) }],
    // The audit summary comes from the signed token; the browser cannot supply its own.
    ["client-supplied fingerprint", { ...checkIn, card_fingerprint: "fp_0123456789ab" }],
    ["client-supplied student", { ...checkIn, student: { nuid: "1234567", display_name: "Someone Else" } }],
    ["client-supplied reservation", { ...checkIn, reservation: { exam_name: "Midterm 2" } }]
  ])("rejects check-in: %s", (_label, value) => {
    expect(proctorCheckInRequestSchema.safeParse(value).success).toBe(false);
  });

  it("requires a reason to undo a check-in", () => {
    const undo = {
      testing_center_id: 3,
      reservation_id: "res_991823",
      client_request_id: "6f1c1c55-2b0a-4b39-9f63-8e2f9b6f7a10",
      reason: "Checked in wrong student"
    };
    expect(proctorUndoCheckInRequestSchema.safeParse(undo).success).toBe(true);
    expect(proctorUndoCheckInRequestSchema.safeParse({ ...undo, reason: " " }).success).toBe(false);
  });
});
