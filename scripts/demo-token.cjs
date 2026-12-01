const jwt = require('jsonwebtoken');
const [tenant = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', user = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'] = process.argv.slice(2);
if (process.env.APP_ENV === 'production') throw new Error('Demo token generator is disabled in production');
const secret = process.env.JWT_SECRET || 'dev-only-replace-with-random-session-secret-32bytes';
console.log(jwt.sign({ tenantId: tenant }, secret, {
  subject: user, issuer: process.env.JWT_ISSUER || 'marketplace-dev',
  audience: process.env.JWT_AUDIENCE || 'marketplace-api', algorithm: 'HS256', expiresIn: '30m',
}));
