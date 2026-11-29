const xo = 'eyJ0eXBlIjoiY29tcG9zaXRlIn0=.eyJqd3QiOiJleUpoYkdjaU9pSklVekkxTmlJc0ltaDBkSEJ6T2k4dmJXVmxjMmh2TG1OdmJTOXBjMjlmWTI5MWJuUnllVjlqYjJSbElqb2lTVTRpTENKb2RIUndjem92TDIxbFpYTm9ieTVqYjIwdmRtVnljMmx2YmlJNklqRWlMQ0owZVhBaU9pSktWMVFpZlEuZXlKbGVIQWlPakU1TlRNeE1EWTFPVFVzSW1oMGRIQnpPaTh2YldWbGMyaHZMbU52YlM5aGJtOXVlVzF2ZFhOZmRYTmxjbDlwWkNJNklqVTJZakpoTlRWaUxUUmxZell0TkRjMVpTMWlZakprTFRFM05UYzNaVE5tWmpFeFpTSXNJbWgwZEhCek9pOHZiV1ZsYzJodkxtTnZiUzlwYm5OMFlXNWpaVjlwWkNJNklqWmpOamRrTXpkaU5qQTJPRFEyWm1WaFl6azNNamhqWkRNME5tUXhaVFF3SWl3aWFXRjBJam94TnprMU5ESTJOVGsxZlEucjUxUmZhSkQ3WXppMG0zSUpId3BTVVY4S2puakFsaXN5aXZvbFJwZHdmOCIsInhvIjoiIn0=';
const parts = xo.split('.');
const p1 = JSON.parse(Buffer.from(parts[1], 'base64').toString());
console.log('Outer:', p1);
const jwtParts = p1.jwt.split('.');
const jwtBody = JSON.parse(Buffer.from(jwtParts[1], 'base64').toString());
console.log('Inner JWT Body:', jwtBody);

