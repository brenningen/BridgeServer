// scripts/create-director-token.js
// Creates a director token in the database and prints it.
// Run: node scripts/create-director-token.js [label]

const { openDatabase } = require('../src/db/database');
const crypto = require('crypto');

const db = openDatabase();
const token = crypto.randomBytes(32).toString('hex');
const label = process.argv[2] || 'default';

db.prepare('INSERT INTO director_tokens (token, label) VALUES (?, ?)').run(token, label);

console.log('Director token created.');
console.log('Label:', label);
console.log('Token:', token);
console.log('');
console.log('Use this token to access the director dashboard:');
console.log('  http://localhost:3000/director/');
console.log('');
console.log('In the director UI, enter the token when prompted.');
console.log('Store it safely — it cannot be retrieved again.');
