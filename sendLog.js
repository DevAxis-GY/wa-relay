// Keeps the most recent /send calls for the web UI, in memory or in a JSON file.

const fs = require('fs');
const path = require('path');

const LIMIT = 200;

function createSendLog({ storage, file }) {
  let entries = []; // newest first
  let writing = Promise.resolve();

  // File mode: load what was saved before the last restart
  if (storage === 'file') {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(saved)) entries = saved.slice(0, LIMIT);
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`[log] could not read ${file}, starting empty: ${err.message}`);
    }
  }

  // Writes run one after another; each writes a temp file then renames it,
  // so a crash mid-write never leaves a half-written log.
  function save() {
    const data = JSON.stringify(entries);
    writing = writing
      .then(async () => {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        await fs.promises.writeFile(tmp, data, { mode: 0o600 }); // holds message text
        await fs.promises.rename(tmp, file);
      })
      .catch((err) => console.error(`[log] could not write ${file}: ${err.message}`));
  }

  return {
    storage,
    add(entry) {
      entries.unshift(entry);
      if (entries.length > LIMIT) entries.length = LIMIT;
      if (storage === 'file') save();
    },
    list() {
      return entries;
    },
  };
}

module.exports = { createSendLog };
