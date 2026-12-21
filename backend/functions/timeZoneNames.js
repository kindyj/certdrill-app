// Checks a time zone name before it is stored on a user, so that every stored name
// is one `AT TIME ZONE` resolves as a zone from the time zone database, with its
// daylight-saving rules.
//
// The name must be listed in pg_timezone_names. That refuses the other forms
// `AT TIME ZONE` accepts: POSIX rules such as 'UTC+5', abbreviations and offsets.
//
// Four listed names are refused as well. `AT TIME ZONE` reads a name as an
// abbreviation before it looks for a zone, and these four are also abbreviations
// of one fixed offset, while the zones of the same name change offset for daylight
// saving: in July 'CET' gives +01:00 where the CET zone is at +02:00. Under the
// default abbreviation set they are the only listed names whose two readings
// differ; timeZoneNames.db.test.js compares every listed name to hold that.
// Current browsers report a city zone instead (Europe/Brussels, not CET).
const ABBREVIATION_SHADOWED = new Set(['CET', 'EET', 'MET', 'WET']);

// Reading pg_timezone_names makes PostgreSQL open every zone file, which takes a
// noticeable fraction of a second, so each checker reads the list on first use and
// keeps it. A failed read is not kept: the next call reads again.
function makeTimeZoneCheck(pool) {
    let names;
    return async function isKnownTimeZone(name) {
        if (!names) {
            names = pool.query('SELECT name FROM pg_timezone_names')
                .then(({ rows }) => new Set(rows.map((row) => row.name)));
            names.catch(() => { names = undefined; });
        }
        return (await names).has(name) && !ABBREVIATION_SHADOWED.has(name);
    };
}

module.exports = { makeTimeZoneCheck, ABBREVIATION_SHADOWED };
