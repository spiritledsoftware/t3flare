// Shared fixture mirroring t3code's `unaccentedMessageSearchText` (54-byte combining-mark GLOB) and
// `ThreadSearch.messageHitsQuery` (`accentInsensitive` GLOB) so both Node and workerd DO SQLite tests cover the
// real query shape without duplication.
import { INDEX_DROPPED_ACCENTS } from "@t3tools/shared/paletteSearch";

const FOLDED_TEXT =
  "replace(replace(COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')), '’', ''''), '‘', '''')";
const STRIPPED_TEXT = Array.from(INDEX_DROPPED_ACCENTS).reduce(
  (inner, accent) => `replace(${inner}, '${accent}', '')`,
  FOLDED_TEXT,
);

/** Mirrors `messageSearchIndex.unaccentedMessageSearchText(sql)` verbatim (54-byte GLOB). */
export const UNACCENTED_MESSAGE_SQL = `CASE WHEN instr(CAST(${FOLDED_TEXT} AS BLOB), x'cc') > 0 AND ${FOLDED_TEXT} GLOB '*[${INDEX_DROPPED_ACCENTS}]*' THEN ${STRIPPED_TEXT} ELSE ${FOLDED_TEXT} END`;

/** Mirrors `ThreadSearch.messageHitsQuery`'s two scan-mode `NOT EXISTS` subqueries using `UNACCENTED_MESSAGE_SQL`. */
export const THREAD_SEARCH_SCAN_QUERY = `SELECT messages.id FROM messages WHERE NOT EXISTS (
  SELECT 1 FROM (SELECT ${UNACCENTED_MESSAGE_SQL} AS text) AS message, json_each(?) AS substring
  WHERE instr(lower(message.text), json_extract(substring.value, '$.token')) = 0
    AND NOT (
      (json_extract(substring.value, '$.needsGlob') OR instr(CAST(message.text AS BLOB), x'c3') > 0)
      AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
    )
) AND NOT EXISTS (
  SELECT 1 FROM (SELECT ${UNACCENTED_MESSAGE_SQL} AS text) AS message, json_each('[]') AS token
  WHERE NOT EXISTS (SELECT 1 FROM json_each(token.value) AS spelling WHERE instr(message.text, spelling.value) > 0)
) ORDER BY messages.id`;

export const THREAD_SEARCH_SEED_SQL = [
  "CREATE TABLE messages (id INTEGER PRIMARY KEY, search_text TEXT, payload_json TEXT)",
  `INSERT INTO messages VALUES
    (1, NULL, '{"text":"pelican"}'),
    (2, NULL, '{"text":"pélican"}'),
    (3, NULL, '{"text":"résumé"}'),
    (4, NULL, '{"text":"resume"}'),
    (5, NULL, '{"text":"re\u0301sume\u0301"}'),
    (6, NULL, '{"text":"hello"}'),
    (7, NULL, '{"text":"fod"}'),
    (8, NULL, '{"text":"re\u0331sume"}')`,
] as const;

export const PELICAN_LONG_GLOB = JSON.stringify([
  {
    token: "pelican",
    accentInsensitive: "*[pP][eEèéêëēĕėęěȅȇẹẻẽếềểễệ][lL][iIìíîïĩīĭįı][cC][aAàáâãäåāăą][nN]*",
    needsGlob: false,
  },
]);

export const RESUME_ACCENTED_GLOB = JSON.stringify([
  {
    token: "résumé",
    accentInsensitive: "*[rRŕŗř][eEèéêëēĕėęěȅȇẹẻẽếềểễệ][sSśŝşš][uUùúûüũūŭůűų][mM][eEèéêëēĕėęěȅȇẹẻẽếềểễệ]*",
    needsGlob: true,
  },
]);

export const FOD_NON_NFD_ACCENTED_GLOB = JSON.stringify([
  {
    token: "fød",
    accentInsensitive: "*[fF][oOòóôõöøōŏőơǒǫǭǿȍȏȫȭȯȱọỏốồổỗộớờởỡợ][dDďđ]*",
    needsGlob: true,
  },
]);

export const SHORT_GLOB = JSON.stringify([{ token: "pe", accentInsensitive: "*[pP][eEé]*", needsGlob: false }]);
