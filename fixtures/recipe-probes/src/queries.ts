// sql-text: positives on lines 2 and 3-5; negatives on lines 6 and 7.
export const read = "SELECT id, name FROM users WHERE active = 1";
export const write = `
  INSERT INTO audit_log (id, note) VALUES (1, 'x')
`;
export const text = "Please select an option";
export const other = "hello world";
