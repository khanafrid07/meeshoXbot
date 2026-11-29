import fs from 'fs';

const acc600 = JSON.parse(fs.readFileSync('src/session_active.json', 'utf8'));
const primesXo = "eyJ0eXBlIjoiY29tcG9zaXRlIn0=.eyJqd3QiOiJleUpoYkdjaU9pSklVekkxTmlJc0ltaDBkSEJ6T2k4dmJXVmxjMmh2TG1OdmJTOXBjMjlmWTI5MWJuUnllVjlqYjJSbElqb2lTVTRpTENKb2RIUndjem92TDIxbFpYTm9ieTVqYjIwdmRtVnljMmx2YmlJNklqRWlMQ0owZVhBaU9pSktWMVFpZlEuZXlKbGVIQWlPakUzT1RVM09ETXpNRGNzSW1oMGRIQnpPaTh2YldWbGMyaHZMbU52YlM5cGJuTjBZVzVqWlY5cFpDSTZJak5qTTJOa1pqRmpOall5TWpSa1l6azNZemc1WTJJeU5EazBNR1F4TURjNUlpd2lhSFIwY0hNNkx5OXRaV1Z6YUc4dVkyOXRMM1Z6WlhKZmFXUWlPaUkyTVRjNE16WXlPVGtpTENKcFlYUWlPakUzT1RVMk1UQTFNRGQ5LmhrbVJYQ3drOTMtY1lnaGY0cUtBcGI2WE1sdWxZeFhIdVdESldibGZvSWciLCJ4byI6IjhmYTgyNWJjZDZiZjRhZTQ4NmYyMjYwMDNjYjA5NDBlIn0=";

function decode(xo) {
    const parts = xo.split('.');
    const p1 = JSON.parse(Buffer.from(parts[1], 'base64').toString());
    const jwtParts = p1.jwt.split('.');
    const jwtBody = JSON.parse(Buffer.from(jwtParts[1], 'base64').toString());
    return { token: p1.xo, jwt: jwtBody };
}

console.log('--- 6001036500 (Our Bot) ---');
console.log('Logged-in XO:', decode(acc600.xo));
console.log('Anon XO:', decode(acc600.identity.anon_xo));

console.log('\n--- 9664714010 (Primes Bot) ---');
console.log('Logged-in XO:', decode(primesXo));

