// scripts/seed-klm-players.js
// Inserts 64 players with names drawn from KLM (Kirkevaag, Lystad og Mjøen) sketches.

const Database = require('better-sqlite3');
const path     = require('path');

const db = new Database(path.join(__dirname, '../data/bridge.db'));

const players = [
  'Bjarne Bakken',       'Torleif Holm',        'Helge Berg',          'Magnar Hansen',
  'Svein Larsen',        'Gunnar Dahl',          'Kåre Strand',         'Leif Haug',
  'Harald Moe',          'Inge Vik',             'Asbjørn Lund',        'Einar Lie',
  'Terje Holt',          'Jostein Nygaard',      'Reidar Svendsen',     'Erling Thorsen',
  'Viggo Kristiansen',   'Dagfinn Halvorsen',    'Steinar Haugen',      'Kjell Moen',
  'Trond Bjørnstad',     'Arve Wold',            'Geir Solberg',        'Oddvar Myrvold',
  'Roald Kaasa',         'Halvard Lindstad',     'Birger Vold',         'Sveinung Gjøvik',
  'Tormod Nerby',        'Gideon Skogen',        'Arnfinn Hauge',       'Sverre Rønning',
  'Øyvind Stølen',       'Thorbjørn Flaten',     'Ragnvald Dybvik',     'Torstein Nesse',
  'Gunvald Hagen',       'Yngve Brendsrød',      'Ivar Sagflaten',      'Odd Tore Vesleby',
  'Borghild Hansen',     'Ragnhild Larsen',      'Ingrid Dahl',         'Gudrun Strand',
  'Astrid Haug',         'Sigrid Moe',           'Marit Vik',           'Kari Lund',
  'Randi Lie',           'Berit Holt',           'Ågot Nygaard',        'Gunnhild Svendsen',
  'Torhild Thorsen',     'Solveig Kristiansen',  'Ingebjørg Halvorsen', 'Hjørdis Haugen',
  'Bjarne Flatby',       'Torleif Skjeseth',     'Helge Rønbeck',       'Magnar Bergsmo',
  'Svein Grotberg',      'Gunnar Huseby',        'Kåre Ødegård',        'Leif Nersveen',
];

const insert = db.prepare('INSERT INTO players (full_name) VALUES (?)');

const insertAll = db.transaction((names) => {
  let count = 0;
  for (const name of names) {
    insert.run(name);
    count++;
  }
  return count;
});

const count = insertAll(players);
console.log(`Inserted ${count} players.`);
db.close();
