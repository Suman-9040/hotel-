/**
 * store.js - JSON file data store for the lightweight server.
 * All data lives in data.json next to this file.
 */
const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'data.json');

let data = null;

function load() {
  if (!data) {
    data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  }
  ['users', 'hotels', 'rooms', 'bookings', 'payments', 'reviews'].forEach(function (key) {
    if (!Array.isArray(data[key])) data[key] = [];
  });
  return data;
}

function save() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

function nextId(collection, pk) {
  const arr = data[collection] || [];
  return arr.reduce(function (m, r) {
    const v = Number(r[pk]) || 0;
    return v > m ? v : m;
  }, 0) + 1;
}

module.exports = { load, save, nextId, get data() { return load(); } };
