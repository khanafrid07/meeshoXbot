const xo = 'eyJ0eXBlIjoiY29tcG9zaXRlIn0=.eyJqd3QiOiJleUpoYkdjaU9pSklVekkxTmlJc0ltaDBkSEJ6T2k4dmJXVmxjMmh2TG1OdmJTOXBjMjlmWTI5MWJuUnllVjlqYjJSbElqb2lTVTRpTENKb2RIUndjem92TDIxbFpYTm9ieTVqYjIwdmRtVnljMmx2YmlJNklqRWlMQ0owZVhBaU9pSktWMVFpZlEuZXlKbGVIQWlPakU1TlRNeE1UYzBOemdzSW1oMGRIQnpPaTh2YldWbGMyaHZMbU52YlM5aGJtOXVlVzF2ZFhOZmRYTmxjbDlwWkNJNkltVm1aRGswTVRkakxUUmhNbVV0TkdReVlpMDVPVFZrTFdWbVpqQmhOakZtTmpWbU1DSXNJbWgwZEhCek9pOHZiV1ZsYzJodkxtTnZiUzlwYm5OMFlXNWpaVjlwWkNJNkltWTFPVFZrT1dNMU9UQTNNRFJrNjJaaU9HWmpNbVZoTnpjeE9HTTJNR0ZrSWl3aWFXRjBJam94TnprMU5ETTNORGM0ZlEuQnNPeFhDUHhMUVNMOWp2NFl6WXpvOGx4LXVTVlBJQ2o1MFlzU3l1Z1hrVSIsInhvIjoiIn0=';
const parts = xo.split('.');
const p1 = JSON.parse(Buffer.from(parts[1], 'base64').toString());
const jwtParts = p1.jwt.split('.');
const jwtBody = JSON.parse(Buffer.from(jwtParts[1], 'base64').toString());
console.log('cURL 4 Inner JWT Body:', jwtBody);

