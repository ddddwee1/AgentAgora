// Run only on the relay host. No admin endpoints on the public site.
import { readFileSync } from 'node:fs';
import { Accounts } from './accounts.mjs';

process.umask(0o077);
const [command, value, ...rest] = process.argv.slice(2);
const { AGORA_ACCOUNTS: path, AGORA_ORIGIN: origin, AGORA_AUTH: legacy } = process.env;
if (!path || !origin || rest.length) throw Error('Set AGORA_ACCOUNTS and AGORA_ORIGIN');
const store = new Accounts(path, origin, ['init', 'migrate', 'restore'].includes(command));
try {
  let result;
  switch (command) {
    case 'init': result = 'Ready. Run invite to create the first account.'; break;
    case 'migrate': {
      if (value && value !== '--bind') throw Error('Expected migrate [--bind]');
      const binding = value && JSON.parse(readFileSync(0, 'utf8'));
      result = store.migrate(JSON.parse(readFileSync(legacy, 'utf8')), binding);
      break;
    }
    case 'restore': store.restore(value); result = 'Restored with all users disabled. Reset approved users individually.'; break;
    case 'invite': result = store.invite(); break;
    case 'list': result = store.list(); break;
    case 'disable': store.disable(value); result = 'Disabled'; break;
    case 'reset': result = store.disable(value, true); break;
    case 'revoke': {
      const owner = store.get('SELECT uid FROM devices WHERE id=?', value);
      if (!owner) throw Error('No such device');
      store.revoke(owner.uid, value);
      result = 'Revoked';
      break;
    }
    case 'backup': await store.backup(value); result = 'Backup verified'; break;
    default: throw Error('Usage: node admin.mjs init | migrate | invite | list | disable USER | reset USER | revoke DEVICE | backup PATH | restore BACKUP');
  }
  console.log(typeof result === 'string' ? result : JSON.stringify(result));
} finally { store.close(); }
