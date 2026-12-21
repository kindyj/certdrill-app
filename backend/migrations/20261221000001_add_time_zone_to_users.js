// The time zone a user's days are counted in on the Profile page: the streak,
// study days, today's confidence and the history chart's window. It holds the
// IANA name the browser reports (for example 'America/New_York'), saved through
// PUT /api/me/time-zone, which stores only a name listed in pg_timezone_names.
//
// A name, not an offset, so the database applies daylight saving itself. NULL
// means no zone has been saved, and that user's days stay UTC days.
//
// Nullable with no default: no table rewrite.
exports.up = (pgm) => {
  pgm.addColumn('users', {
    time_zone: { type: 'text', notNull: false },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('users', 'time_zone');
};
