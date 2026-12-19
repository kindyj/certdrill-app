const { expressjwt: expressJwt } = require('express-jwt');
const jwksRsa = require('jwks-rsa');

// B2C token issuer uses lowercase tenant name — normalise here to avoid mismatch
const tenantLower = (process.env.AZURE_B2C_TENANT_NAME || '').toLowerCase();

const auth = expressJwt({
    secret: jwksRsa.expressJwtSecret({
        cache: true,
        rateLimit: true,
        jwksRequestsPerMinute: 5,
        jwksUri: `https://${tenantLower}.b2clogin.com/${tenantLower}.onmicrosoft.com/${process.env.AZURE_B2C_USER_FLOW}/discovery/v2.0/keys`,
    }),
    audience: process.env.AZURE_B2C_CLIENT_ID,
    issuer: `https://${tenantLower}.b2clogin.com/${process.env.AZURE_B2C_TENANT_ID}/v2.0/`,
    algorithms: ['RS256'],
    clockTolerance: 300, // 5-minute tolerance for clock skew between server and Azure B2C
});

module.exports = auth;
