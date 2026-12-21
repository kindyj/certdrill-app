// Checks a time zone name against the names PostgreSQL knows (pg_timezone_names).
//
// Only a name from that list is stored on a user, so every stored name is a zone
// `AT TIME ZONE` resolves from the time zone database; it also accepts other forms
// (POSIX rules such as 'UTC+5', abbreviations, offsets), which are refused here.
//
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
        return (await names).has(name);
    };
}

module.exports = { makeTimeZoneCheck };
