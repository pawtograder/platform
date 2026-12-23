/**
 * The section time zone allowlist (#986 review, item 2): one list, used by the picker and enforced
 * by the database, holding only zones the client can compute with.
 */
import { readdirSync, readFileSync } from "fs";
import path from "path";
import { TZDate } from "@date-fns/tz";
import { render } from "@testing-library/react";
import { SECTION_TIME_ZONE_OPTIONS, SECTION_TIME_ZONES, isSectionTimeZone } from "@/lib/sectionTimeZones";
import { SectionTimeZoneOptions } from "@/components/ui/section-time-zone-options";
import fixture from "../sql/section-time-zones.cases.json";

/** The array in the latest migration that defines sections_validate_time_zone. */
function databaseAllowlist(): string[] {
  const dir = path.join(__dirname, "../../supabase/migrations");
  const latest = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(path.join(dir, name), "utf8"))
    .filter((sql) => /FUNCTION public\.sections_validate_time_zone\(/.test(sql))
    .pop();
  const body = latest?.match(/FUNCTION public\.sections_validate_time_zone\([\s\S]*?ARRAY\[([\s\S]*?)\]/)?.[1];
  if (!body) {
    throw new Error("no ARRAY[...] allowlist in sections_validate_time_zone");
  }
  return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

describe("section time zone allowlist", () => {
  test("the database enforces the same list the client uses", () => {
    expect(databaseAllowlist()).toEqual([...SECTION_TIME_ZONES]);
  });

  test("has no duplicates, and every entry has a label", () => {
    expect(new Set(SECTION_TIME_ZONES).size).toBe(SECTION_TIME_ZONES.length);
    for (const { zone, label } of SECTION_TIME_ZONE_OPTIONS) {
      expect(label.trim()).not.toBe("");
      expect(label).not.toBe(zone);
    }
  });

  test("includes every US zone in the IANA country table, and London", () => {
    // zone.tab, country code US (tzdata 2025): 29 zones.
    const US_ZONES = [
      "America/New_York",
      "America/Detroit",
      "America/Kentucky/Louisville",
      "America/Kentucky/Monticello",
      "America/Indiana/Indianapolis",
      "America/Indiana/Vincennes",
      "America/Indiana/Winamac",
      "America/Indiana/Marengo",
      "America/Indiana/Petersburg",
      "America/Indiana/Vevay",
      "America/Chicago",
      "America/Indiana/Tell_City",
      "America/Indiana/Knox",
      "America/Menominee",
      "America/North_Dakota/Center",
      "America/North_Dakota/New_Salem",
      "America/North_Dakota/Beulah",
      "America/Denver",
      "America/Boise",
      "America/Phoenix",
      "America/Los_Angeles",
      "America/Anchorage",
      "America/Juneau",
      "America/Sitka",
      "America/Metlakatla",
      "America/Yakutat",
      "America/Nome",
      "America/Adak",
      "Pacific/Honolulu"
    ];
    expect(US_ZONES).toHaveLength(29);
    expect(US_ZONES.filter((zone) => !SECTION_TIME_ZONES.includes(zone))).toEqual([]);
    expect(SECTION_TIME_ZONES).toContain("Europe/London");
  });

  test.each(SECTION_TIME_ZONES.map((zone) => [zone]))("%s works in TZDate and Intl", (zone) => {
    // A wall clock and an instant both convert, in both directions.
    const wallClock = new TZDate(2026, 9, 19, 17, 0, 0, zone);
    expect(Number.isFinite(wallClock.getTime())).toBe(true);
    const instant = new TZDate(Date.UTC(2026, 2, 8, 12), zone);
    expect(Number.isFinite(instant.getTimezoneOffset())).toBe(true);
    expect(() => new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(instant)).not.toThrow();
  });

  test("rejects names TZDate cannot use, including Factory and posix/ ones Postgres knows", () => {
    for (const zone of [...fixture.unusableTimeZones, "", null, undefined]) {
      expect(isSectionTimeZone(zone)).toBe(false);
    }
    for (const zone of fixture.unusableTimeZones) {
      expect(Number.isNaN(new TZDate(2026, 0, 1, 0, 0, 0, zone).getTime())).toBe(true);
    }
  });
});

describe("the section time zone picker", () => {
  const optionValues = (ui: React.ReactElement) => {
    const { container } = render(<select>{ui}</select>);
    return [...container.querySelectorAll("option")].map((option) => ({
      value: option.value,
      disabled: option.disabled
    }));
  };

  test("offers the course zone and exactly the allowed zones", () => {
    const options = optionValues(<SectionTimeZoneOptions courseTimeZone="America/New_York" />);
    expect(options[0]).toEqual({ value: "", disabled: false });
    expect(options.slice(1).map((option) => option.value)).toEqual([...SECTION_TIME_ZONES]);
  });

  test("labels each zone readably, with its IANA name", () => {
    const { container } = render(
      <select>
        <SectionTimeZoneOptions courseTimeZone="America/New_York" />
      </select>
    );
    const adak = container.querySelector('option[value="America/Adak"]');
    expect(adak?.textContent).toBe("US Hawaii-Aleutian: western Aleutian Islands (America/Adak)");
  });

  test("shows a stored zone that is not allowed, but does not offer it", () => {
    const options = optionValues(<SectionTimeZoneOptions courseTimeZone="America/New_York" currentValue="Factory" />);
    expect(options.filter((option) => option.value === "Factory")).toEqual([{ value: "Factory", disabled: true }]);
    expect(options.filter((option) => !option.disabled).map((option) => option.value)).toEqual([
      "",
      ...SECTION_TIME_ZONES
    ]);
  });
});
