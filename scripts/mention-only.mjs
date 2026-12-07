// Manage the per-group "require an @ to reply" list.
//
//   node scripts/mention-only.mjs list
//   node scripts/mention-only.mjs add    oc_xxxxxxxx
//   node scripts/mention-only.mjs remove oc_xxxxxxxx
//
// The plugin reads $DSH_HOME/lark-patch/mention-only-groups.json on every inbound
// message (mtime cached), so changes take effect on the next message: no dsh
// restart, no plugin reload, no Feishu reconnect.
//
// The file is always written WITHOUT a BOM (a BOM breaks JSON.parse in older
// readers), and reads tolerate one anyway.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const path = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'lark-patch', 'mention-only-groups.json');

function read() {
  try {
    const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function write(ids) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify([...new Set(ids)]), { encoding: 'utf8' });
}

const [command, chatId] = process.argv.slice(2);

switch (command) {
  case 'list': {
    const ids = read();
    console.log(JSON.stringify({ path, count: ids.length, chatIds: ids }, null, 2));
    break;
  }
  case 'add': {
    if (!/^oc_[0-9a-zA-Z]+$/.test(chatId ?? '')) {
      console.error('usage: mention-only.mjs add <oc_...>');
      process.exit(2);
    }
    write([...read(), chatId]);
    console.log(JSON.stringify({ ok: true, path, chatIds: read() }));
    break;
  }
  case 'remove': {
    if (!chatId) { console.error('usage: mention-only.mjs remove <oc_...>'); process.exit(2); }
    write(read().filter((id) => id !== chatId));
    console.log(JSON.stringify({ ok: true, path, chatIds: read() }));
    break;
  }
  default: {
    console.error('usage: mention-only.mjs list|add|remove [chatId]');
    process.exit(2);
  }
}
