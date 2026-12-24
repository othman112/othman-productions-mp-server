'use strict';
// Loads the shared deck (app/content/cards.json) and keeps only the fields a round needs.

const fs = require('node:fs');
const path = require('node:path');

function loadCards(contentDir) {
  const file = path.join(contentDir, 'cards.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || !Array.isArray(data.cards)) throw new Error(`${file}: missing "cards" array`);
  const seen = new Set();
  const cards = [];
  for (const c of data.cards) {
    if (!c || typeof c.id !== 'string' || typeof c.prompt !== 'string') throw new Error(`${file}: bad card ${JSON.stringify(c)}`);
    if (seen.has(c.id)) throw new Error(`${file}: duplicate card id ${c.id}`);
    seen.add(c.id);
    cards.push({
      id: c.id,
      title: String(c.title || ''),
      prompt: c.prompt,
      image: String(c.image || ''),
      alt: String(c.alt || c.title || ''),
    });
  }
  if (cards.length === 0) throw new Error(`${file}: deck is empty`);
  return cards;
}

module.exports = { loadCards };
