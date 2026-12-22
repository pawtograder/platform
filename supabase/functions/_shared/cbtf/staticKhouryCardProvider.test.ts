/**
 * Run from supabase/functions:  deno test --no-check --allow-env _shared/cbtf/staticKhouryCardProvider.test.ts
 */
import { assert, assertEquals, assertInstanceOf, assertThrows } from "jsr:@std/assert@^1";
import { UpstreamError } from "./http.ts";
import {
  FakeKhouryCardProvider,
  getKhouryCardProvider,
  resetStaticInProductionWarningForTests
} from "./khouryCardProvider.ts";
import { getPrairieTestProvider } from "./prairieTestProvider.ts";
import { resolveCbtfProviderKind } from "./providerKind.ts";
import { parseKhouryPhoto } from "./parse.ts";
import {
  parseStaticCards,
  STATIC_CARD_PLACEHOLDER_PHOTO,
  STATIC_CARDS_MAX_ENTRIES,
  StaticKhouryCardProvider
} from "./staticKhouryCardProvider.ts";
import { TEST_PLACEHOLDER_PHOTO_PNG_BASE64 } from "./testPhoto.ts";

// Fictional values only.
const SERIAL = "1234567890";
const EMAIL = "test.student@northeastern.edu";
const CARDS = JSON.stringify({
  [SERIAL]: {
    email: "Test.Student@Northeastern.edu",
    nuid: "1234567",
    first_name: "Test",
    last_name: "Student",
    preferred_name: "Testy"
  },
  "0987654321": { email: "minimal.tester@northeastern.edu" },
  "5555500000": { email: "lost.card@northeastern.edu", card_status: "lost" }
});

const ENV_VARS = [
  "KHOURY_CARD_PROVIDER",
  "KHOURY_CARD_ALLOW_STATIC",
  "KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION",
  "KHOURY_CARD_STATIC_CARDS",
  "PRAIRIETEST_PROVIDER",
  "ENVIRONMENT",
  "DEPLOY_KIND",
  "E2E_ENABLE",
  "END_TO_END_SECRET",
  "SUPABASE_URL",
  "SUPABASE_PUBLIC_URL"
];

function withEnv(values: Record<string, string | undefined>, f: () => void) {
  const saved = Object.fromEntries(ENV_VARS.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of ENV_VARS) Deno.env.delete(k);
    for (const [k, v] of Object.entries(values)) if (v !== undefined) Deno.env.set(k, v);
    f();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

function errorOf(f: () => unknown): Error {
  try {
    f();
  } catch (e) {
    assertInstanceOf(e, Error);
    return e;
  }
  throw new Error("expected a throw");
}

Deno.test("static provider: card lookup returns the configured student, normalized", async () => {
  const p = new StaticKhouryCardProvider(CARDS);
  assertEquals(p.size, 3);
  assertEquals(await p.lookupByCardSerial(SERIAL), {
    ok: true,
    student: {
      nuid: "001234567",
      email: EMAIL,
      first_name: "Test",
      last_name: "Student",
      preferred_name: "Testy",
      card_status: "active",
      photo: null,
      photo_rejected: false
    }
  });
  assertEquals(await p.lookupByCardSerial(`  ${SERIAL}\n`), await p.lookupByCardSerial(SERIAL));
  assertEquals(await p.lookupByCardSerial("1111111111"), { ok: false, code: "card_not_found" });
});

Deno.test("static provider: optional fields default, and card_status is passed through", async () => {
  const p = new StaticKhouryCardProvider(CARDS);
  const minimal = await p.lookupByCardSerial("0987654321");
  assert(minimal.ok);
  assertEquals(minimal.student.nuid, "");
  assertEquals(minimal.student.first_name, "Test");
  assertEquals(minimal.student.last_name, "Student");
  assertEquals(minimal.student.preferred_name, null);
  assertEquals(minimal.student.card_status, "active");
  const lost = await p.lookupByCardSerial("5555500000");
  assert(lost.ok);
  assertEquals(lost.student.card_status, "lost");
});

Deno.test("static provider: results are copies", async () => {
  const p = new StaticKhouryCardProvider(CARDS);
  const a = await p.lookupByCardSerial(SERIAL);
  assert(a.ok);
  a.student.email = "changed@example.edu";
  const b = await p.lookupByCardSerial(SERIAL);
  assert(b.ok);
  assertEquals(b.student.email, EMAIL);
});

Deno.test("static provider: student lookup by NUID or email", async () => {
  const p = new StaticKhouryCardProvider(CARDS);
  for (const query of [{ nuid: "001234567" }, { nuid: "1234567" }, { email: " TEST.student@northeastern.edu " }]) {
    const r = await p.lookupByStudent(query);
    assert(r.ok, JSON.stringify(query));
    assertEquals(r.student.email, EMAIL);
  }
  assertEquals(await p.lookupByStudent({ nuid: "009999999" }), { ok: false, code: "student_not_found" });
  assertEquals(await p.lookupByStudent({ email: "nobody@northeastern.edu" }), { ok: false, code: "student_not_found" });
  assertEquals(await p.lookupByStudent({}), { ok: false, code: "student_not_found" });
  // An entry without a NUID is never found by an empty NUID.
  assertEquals(await p.lookupByStudent({ nuid: "" }), { ok: false, code: "student_not_found" });
});

Deno.test('static provider: "photo": "placeholder" returns the built-in test image', async () => {
  assertEquals(STATIC_CARD_PLACEHOLDER_PHOTO, "placeholder");
  const p = new StaticKhouryCardProvider(
    JSON.stringify({
      [SERIAL]: { email: EMAIL, nuid: "1234567", photo: "placeholder" },
      "0987654321": { email: "minimal.tester@northeastern.edu", photo: null }
    })
  );
  const withPhoto = await p.lookupByCardSerial(SERIAL);
  assert(withPhoto.ok);
  assertEquals(withPhoto.student.photo, {
    content_type: "image/png",
    base64: TEST_PLACEHOLDER_PHOTO_PNG_BASE64,
    updated_at: null
  });
  assertEquals(withPhoto.student.photo_rejected, false);
  // The same photo through the student lookup the proctor desk uses.
  const byNuid = await p.lookupByStudent({ nuid: "001234567" });
  assert(byNuid.ok);
  assertEquals(byNuid.student.photo?.base64, TEST_PLACEHOLDER_PHOTO_PNG_BASE64);
  // "photo": null means no photo, like an entry without the field.
  const without = await p.lookupByCardSerial("0987654321");
  assert(without.ok);
  assertEquals(without.student.photo, null);
});

Deno.test("static provider: the placeholder passes the same checks as a Khoury photo", () => {
  assert(!TEST_PLACEHOLDER_PHOTO_PNG_BASE64.startsWith("data:"));
  const parsed = parseKhouryPhoto({ content_type: "image/png", base64: TEST_PLACEHOLDER_PHOTO_PNG_BASE64 });
  assert(parsed !== null, "placeholder failed parseKhouryPhoto");
  assertEquals(parsed.base64, TEST_PLACEHOLDER_PHOTO_PNG_BASE64);
});

Deno.test('static provider: any photo value but "placeholder" is refused without echoing it', () => {
  const pasted = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
  for (const photo of [pasted, "Placeholder", "data:image/png;base64,AAAA", true, 1, {}, ["placeholder"]]) {
    const e = errorOf(() => new StaticKhouryCardProvider(JSON.stringify({ [SERIAL]: { email: EMAIL, photo } })));
    assertInstanceOf(e, UpstreamError);
    assertEquals(e.kind, "config");
    assert(e.message.includes('entry 1: "photo" may only be "placeholder"'), e.message);
    assert(!e.message.includes(pasted), e.message);
    assert(!e.message.includes("data:"), e.message);
    assert(!e.message.includes(SERIAL), e.message);
    assert(!e.message.includes(EMAIL), e.message);
  }
});

Deno.test("static provider: invalid configuration throws a config error that leaks no serial or email", () => {
  const secretSerial = "9876543210123";
  const secretEmail = "leak.check@northeastern.edu";
  const cases: Array<string | undefined> = [
    undefined,
    "",
    "not json",
    "[]",
    "null",
    "{}",
    JSON.stringify({ [secretSerial]: "just a string" }),
    JSON.stringify({ [secretSerial]: { nuid: "001234567" } }),
    JSON.stringify({ [secretSerial]: { email: "not-an-email" } }),
    JSON.stringify({ [secretSerial]: { email: secretEmail, nuid: "12345678901" } }),
    JSON.stringify({ [secretSerial]: { email: secretEmail, card_status: "stolen" } }),
    JSON.stringify({ [secretSerial]: { email: secretEmail, first_name: "" } }),
    JSON.stringify({ [secretSerial]: { email: secretEmail, photo: "x" } }),
    JSON.stringify({ [` ${secretSerial}`]: { email: secretEmail } }),
    JSON.stringify({ [`${secretSerial}\t`]: { email: secretEmail } }),
    // A bad second entry is reported by position.
    JSON.stringify({ [SERIAL]: { email: EMAIL }, [secretSerial]: { email: secretEmail, nuid: "abc" } }),
    // Truncated JSON that still contains the values.
    `{"${secretSerial}": {"email": "${secretEmail}"`
  ];
  for (const raw of cases) {
    const e = errorOf(() => new StaticKhouryCardProvider(raw));
    assertInstanceOf(e, UpstreamError);
    assertEquals(e.kind, "config");
    assert(!e.message.includes(secretSerial), e.message);
    assert(!e.message.includes(secretEmail), e.message);
    assert(!e.message.includes("leak.check"), e.message);
    assert(e.message.includes("KHOURY_CARD_STATIC_CARDS"), e.message);
  }
  const second = errorOf(() =>
    parseStaticCards(
      JSON.stringify({ [SERIAL]: { email: EMAIL }, [secretSerial]: { email: secretEmail, nuid: "abc" } })
    )
  );
  assert(second.message.includes("entry 2"), second.message);
});

Deno.test("static provider: at most STATIC_CARDS_MAX_ENTRIES entries", () => {
  const make = (n: number) =>
    JSON.stringify(
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`${1000000000 + i}`, { email: `tester${i}@northeastern.edu` }])
      )
    );
  assertEquals(new StaticKhouryCardProvider(make(STATIC_CARDS_MAX_ENTRIES)).size, STATIC_CARDS_MAX_ENTRIES);
  const e = errorOf(() => new StaticKhouryCardProvider(make(STATIC_CARDS_MAX_ENTRIES + 1)));
  assertInstanceOf(e, UpstreamError);
  assert(e.message.includes(String(STATIC_CARDS_MAX_ENTRIES + 1)), e.message);
  assert(!e.message.includes("1000000000"), e.message);
  assert(!e.message.includes("tester"), e.message);
});

Deno.test("getKhouryCardProvider: static needs KHOURY_CARD_ALLOW_STATIC=true", () => {
  for (const allow of [undefined, "", "false", "1", "yes"]) {
    withEnv(
      { KHOURY_CARD_PROVIDER: "static", KHOURY_CARD_ALLOW_STATIC: allow, KHOURY_CARD_STATIC_CARDS: CARDS },
      () => {
        const e = errorOf(() => getKhouryCardProvider());
        assert(e.message.includes("KHOURY_CARD_ALLOW_STATIC"), e.message);
      }
    );
  }
  for (const allow of ["true", " TRUE "]) {
    withEnv(
      {
        KHOURY_CARD_PROVIDER: "Static",
        KHOURY_CARD_ALLOW_STATIC: allow,
        KHOURY_CARD_STATIC_CARDS: CARDS,
        ENVIRONMENT: "staging",
        DEPLOY_KIND: "staging"
      },
      () => {
        assertInstanceOf(getKhouryCardProvider(), StaticKhouryCardProvider);
      }
    );
  }
});

Deno.test("getKhouryCardProvider: static is refused in production", () => {
  for (const env of [
    { ENVIRONMENT: "production", DEPLOY_KIND: "production" },
    { ENVIRONMENT: "production" },
    { DEPLOY_KIND: "production" },
    { ENVIRONMENT: " Production " },
    // Either variable saying production is enough.
    { ENVIRONMENT: "staging", DEPLOY_KIND: "production" }
  ]) {
    withEnv(
      { KHOURY_CARD_PROVIDER: "static", KHOURY_CARD_ALLOW_STATIC: "true", KHOURY_CARD_STATIC_CARDS: CARDS, ...env },
      () => {
        const e = errorOf(() => getKhouryCardProvider());
        assert(e.message.includes("production"), e.message);
      }
    );
  }
  for (const env of [{}, { ENVIRONMENT: "preview" }, { ENVIRONMENT: "dev" }]) {
    withEnv(
      { KHOURY_CARD_PROVIDER: "static", KHOURY_CARD_ALLOW_STATIC: "true", KHOURY_CARD_STATIC_CARDS: CARDS, ...env },
      () => {
        assertInstanceOf(getKhouryCardProvider(), StaticKhouryCardProvider);
      }
    );
  }
});

Deno.test("getKhouryCardProvider: KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION admits static in production", () => {
  const base = { KHOURY_CARD_PROVIDER: "static", KHOURY_CARD_STATIC_CARDS: CARDS, ENVIRONMENT: "production" };
  // Only the exact value "true" (case- and whitespace-insensitive) opens it.
  for (const allowProd of [undefined, "", "false", "1", "yes"]) {
    withEnv({ ...base, KHOURY_CARD_ALLOW_STATIC: "true", KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION: allowProd }, () => {
      const e = errorOf(() => getKhouryCardProvider());
      assert(e.message.includes("KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION"), e.message);
    });
  }
  for (const allowProd of ["true", " TRUE "]) {
    withEnv({ ...base, KHOURY_CARD_ALLOW_STATIC: "true", KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION: allowProd }, () => {
      assertInstanceOf(getKhouryCardProvider(), StaticKhouryCardProvider);
    });
  }
  // The production opt-in does not replace the first one.
  withEnv({ ...base, KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION: "true" }, () => {
    const e = errorOf(() => getKhouryCardProvider());
    assert(e.message.includes("KHOURY_CARD_ALLOW_STATIC=true"), e.message);
  });
});

Deno.test("getKhouryCardProvider: production static warns once, and not for an invalid list", () => {
  const warnings: unknown[][] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args);
  try {
    const base = {
      KHOURY_CARD_PROVIDER: "static",
      KHOURY_CARD_ALLOW_STATIC: "true",
      KHOURY_CARD_ALLOW_STATIC_IN_PRODUCTION: "true",
      ENVIRONMENT: "production"
    };
    resetStaticInProductionWarningForTests();
    withEnv({ ...base, KHOURY_CARD_STATIC_CARDS: "{}" }, () => {
      errorOf(() => getKhouryCardProvider());
    });
    assertEquals(warnings.length, 0);
    withEnv({ ...base, KHOURY_CARD_STATIC_CARDS: CARDS }, () => {
      getKhouryCardProvider();
      getKhouryCardProvider();
    });
    assertEquals(warnings.length, 1);
    // Outside production, nothing is logged.
    resetStaticInProductionWarningForTests();
    withEnv({ ...base, ENVIRONMENT: "staging", KHOURY_CARD_STATIC_CARDS: CARDS }, () => {
      getKhouryCardProvider();
    });
    assertEquals(warnings.length, 1);
  } finally {
    console.warn = realWarn;
  }
});

Deno.test("getKhouryCardProvider: static with a missing or invalid list fails closed", () => {
  for (const cards of [undefined, "{", "{}"]) {
    withEnv(
      { KHOURY_CARD_PROVIDER: "static", KHOURY_CARD_ALLOW_STATIC: "true", KHOURY_CARD_STATIC_CARDS: cards },
      () => {
        assertInstanceOf(
          errorOf(() => getKhouryCardProvider()),
          UpstreamError
        );
      }
    );
  }
});

Deno.test("static is not a PrairieTest provider kind", () => {
  withEnv({ PRAIRIETEST_PROVIDER: "static", KHOURY_CARD_ALLOW_STATIC: "true" }, () => {
    assertThrows(() => resolveCbtfProviderKind("PRAIRIETEST_PROVIDER"));
    assertThrows(() => getPrairieTestProvider({} as unknown as Parameters<typeof getPrairieTestProvider>[0]));
  });
  // Without the extra kind, the resolver still refuses it for any variable.
  withEnv({ KHOURY_CARD_PROVIDER: "static" }, () => {
    assertThrows(() => resolveCbtfProviderKind("KHOURY_CARD_PROVIDER"));
    assertEquals(resolveCbtfProviderKind("KHOURY_CARD_PROVIDER", ["static"]), "static");
  });
  // The existing kinds are unchanged.
  withEnv({ KHOURY_CARD_PROVIDER: "fake" }, () => {
    assertInstanceOf(getKhouryCardProvider(), FakeKhouryCardProvider);
  });
});
