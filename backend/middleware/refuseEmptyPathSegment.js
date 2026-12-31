// Answers 404 for a request whose path has an empty segment: two slashes in a row, at the
// start, in the middle or at the end. No route here has such a path.
//
// req.path leaves out the query string. One trailing slash is not an empty segment, and an
// encoded slash (%2F) is part of the segment it appears in, so neither is matched.
function refuseEmptyPathSegment(req, res, next) {
    if (req.path.includes('//')) return res.status(404).json({ error: 'Not found.' });
    next();
}

module.exports = refuseEmptyPathSegment;
