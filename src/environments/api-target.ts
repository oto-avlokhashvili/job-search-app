export const API_TARGET =
  process.env['API_TARGET'] ??
  (process.env['NODE_ENV'] === 'production'
    ? 'https://job-search-api-production-1bec5b94.up.railway.app'
    : 'http://localhost:3000');
