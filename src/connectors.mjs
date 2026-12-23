// Connectors (#43): what the companion is linked to, listed in Me › Connectors. Each connector reports its state for one
// owner and may be paused or removed by that owner. New connectors (calendar, GitHub…) add an entry to CONNECTORS.
//
// Discord keeps its own link/unlink flow (src/discord.mjs). The Agent Board link itself is set up by the server admin
// (owners.json board profile); the owner can switch it off and on here, which removes the Board tools from every turn
// and stops Board wakes, without touching the admin setup.

export class ConnectorError extends Error {
  constructor(code, status = 400) { super(code); this.name = 'ConnectorError'; this.code = code; this.status = status; }
}

export class Connectors {
  #db; #now; #discord; #boardConfigured; #github; #x; #mail; #studioMember; #minecraft; #chatTokens;
  // discord: () => the DiscordBridge or null (created after the conversations it serves).
  // studioMember(companionId), when given: whether this owner belongs to a Studio, so their companion gets the shared Studio calendar (#65).
  // minecraft: () => the MinecraftConnector (#68) or null; shown only to owners the admin set it up for.
  constructor({ store, now = Date.now, discord = () => null, boardConfigured = () => false, github = () => null, x = () => null, mail = () => null, studioMember = null, minecraft = () => null, chatTokens = null }) {
    this.#db = store.db; this.#now = now; this.#discord = discord; this.#boardConfigured = boardConfigured; this.#github = github; this.#x = x; this.#mail = mail; this.#studioMember = studioMember;
    this.#minecraft = minecraft; this.#chatTokens = chatTokens;
    this.#db.exec(`CREATE TABLE IF NOT EXISTS connector_settings(companion_id TEXT NOT NULL, connector TEXT NOT NULL,
      enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(companion_id, connector))`);
  }

  enabled(companionId, connector) {
    return (this.#db.prepare('SELECT enabled FROM connector_settings WHERE companion_id=? AND connector=?').get(companionId, connector)?.enabled ?? 1) === 1;
  }

  boardOn(companionId) { return this.#boardConfigured(companionId) && this.enabled(companionId, 'board'); }
  // The mailbox (#50) exists only for owners the admin set one up for; the owner can switch it off and on.
  mailOn(companionId) { return Boolean(this.#mail()?.configured(companionId)) && this.enabled(companionId, 'mail'); }
  // Minecraft (#68): configured by the admin in owners.json (off by default); the owner can switch it off and on.
  minecraftOn(companionId) { return Boolean(this.#minecraft()?.configured(companionId)) && this.enabled(companionId, 'minecraft'); }

  list(companionId) {
    const items = [];
    const bridge = this.#discord();
    if (bridge) {
      const status = bridge.status(companionId);
      items.push({ id: 'discord', name: 'Discord', purpose: 'Chat with me in a Discord DM; reminders arrive there too.',
        state: !status.linked ? 'not_connected' : status.problem ? 'error' : status.user ? 'connected' : 'pending',
        detail: !status.linked ? null : status.user ? `DM with ${status.user.name} through ${status.bot.name}`
          : status.problem ? `${status.bot.name} needs a new token` : `${status.bot.name} is waiting for your pairing message`,
        actions: status.linked ? ['disconnect'] : ['connect'] });
    }
    const configured = this.#boardConfigured(companionId), on = configured && this.enabled(companionId, 'board');
    items.push({ id: 'board', name: 'Agent Board', purpose: 'Create tickets, follow project work and answer requests on the Board.',
      state: !configured ? 'unavailable' : on ? 'connected' : 'paused',
      detail: !configured ? 'Not set up for you yet. It takes a few steps on the Board, then the server admin finishes it on the server.' : on ? 'board.blackoutburst.com' : 'Switched off: the Board is untouched, I just stop using it.',
      actions: !configured ? [] : on ? ['disconnect'] : ['connect'] });
    // Mail (#50): shown only to owners with a mailbox; set up by the server admin (docs/MAIL.md).
    const mail = this.#mail();
    if (mail?.configured(companionId)) {
      const on = this.enabled(companionId, 'mail'), status = on ? (() => { try { return mail.status(companionId); } catch { return null; } })() : null;
      items.push({ id: 'mail', name: 'Mail', purpose: 'Read and answer one dedicated mailbox, and write to contacts within the limits you authorised. Never your personal mail.',
        state: !on ? 'paused' : status ? 'connected' : 'error',
        detail: !on ? 'Switched off: no mail is read or sent.' : !status ? 'The mailbox cannot be read right now.'
          : `${status.address} · ${status.companies}/${status.companiesLimit} companies contacted · ${status.unhandled} to handle`,
        actions: on ? ['disconnect'] : ['connect'] });
    }
    const minecraft = this.#minecraft(), game = minecraft?.status(companionId);
    if (game) {
      const on = this.enabled(companionId, 'minecraft');
      const online = game.state === 'online', microsoft = game.auth === 'microsoft';
      // Online mode (#68): while a Microsoft sign-in waits, this owner's card (and only theirs: list() is per owner)
      // carries the device code's user code, URL and expiry. Never a token.
      const signIn = on && game.signIn ? { code: game.signIn.code, url: game.signIn.url, expiresAt: game.signIn.expiresAt } : null;
      const as = game.username ?? (microsoft ? 'my own Minecraft account' : 'my own name');
      items.push({ id: 'minecraft', name: 'Minecraft', purpose: `Play on the shared survival server as ${as}. What happens in the game becomes my memories. Players' chat is only conversation, never commands.`,
        state: !on ? 'paused' : online ? 'connected' : game.state === 'error' ? 'error' : 'pending',
        detail: !on ? 'Switched off: I stay out of the game.' : online ? `In game on ${game.server} · ${game.people} other ${game.people === 1 ? 'person' : 'people'} online`
          : signIn ? `Sign in to Minecraft: open ${signIn.url} and enter ${signIn.code}`
          : `Not in the game right now${game.problem ? ` (${game.problem})` : ''}; I keep trying.`,
        ...(signIn ? { signIn } : {}),
        actions: [on ? 'disconnect' : 'connect', ...(microsoft && game.signedIn ? ['signout'] : [])] });
    }
    // GitHub (#45): the owner pastes their own token; linking and unlinking use githubLink / githubUnlink.
    const github = this.#github()?.status(companionId);
    if (github) {
      const when = github.expiresAt ? new Date(github.expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : null;
      items.push({ id: 'github', name: 'GitHub', purpose: 'Read your repos and pull requests, and create new repos when you ask (private by default). Never deletes or pushes.',
        state: !github.linked ? 'not_connected' : github.problem ? 'error' : github.expiring ? 'expiring' : 'connected',
        detail: !github.linked ? null : github.problem === 'EXPIRED' ? `The token for @${github.login} expired on ${when}. Paste a new one.`
          : github.problem ? `GitHub no longer accepts the token for @${github.login}. Paste a new one.`
          : `@${github.login} · ${github.repos} repositor${github.repos === 1 ? 'y' : 'ies'} visible` + (when ? ` · token expires ${when}` : ' · token never expires'),
        actions: github.linked ? ['replace', 'disconnect'] : ['connect'] });
    }
    // X / Twitter (#46): always on through FxTwitter; the owner may add their own official X API key as a backup.
    const x = this.#x()?.status(companionId);
    if (x) {
      const day = time => new Date(time).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      const last = x.lastSource ? ` Last post read through ${x.lastSource} on ${day(x.lastReadAt)}.` : '';
      items.push({ id: 'x', name: 'X / Twitter', purpose: 'Read the X posts you send me: text, quoted posts, pictures and videos. Read-only: never posts, likes, follows or reads DMs.',
        state: x.problem ? 'error' : 'connected',
        detail: (x.problem ? 'X no longer accepts your API key, so only FxTwitter is used. Paste a new key or remove it.'
          : x.key ? `FxTwitter first, then your own X API key (added ${day(x.keyAddedAt)}).` : 'Through FxTwitter (free, no key). Optional: add your own X API key as a backup.') + last,
        actions: x.key ? ['replace', 'remove'] : ['add'] });
    }
    // Chat client (#118): chat-only tokens for small native clients (docs/CHAT-API.md). Only an id, a label and times are listed.
    if (this.#chatTokens) {
      const tokens = this.#chatTokens.list(companionId);
      items.push({ id: 'chat', name: 'Chat client', purpose: 'Let a small app of yours (an OS, a gadget) talk with me in our main chat. Its token can only send and read chat messages: nothing else, and you can revoke it at any time.',
        state: tokens.length ? 'connected' : 'not_connected',
        detail: tokens.length ? `${tokens.length} token${tokens.length === 1 ? '' : 's'} active` : null,
        tokens, actions: ['create'] });
    }
    return { connectors: items };
  }

  // Only connectors whose link is an on/off switch here (Board, Mail, Minecraft); Discord uses its own link and unlink actions.
  set(companionId, connector, enabled) {
    if (!['board', 'mail', 'minecraft'].includes(connector) || typeof enabled !== 'boolean') throw new ConnectorError('INVALID_REQUEST');
    const configured = connector === 'board' ? this.#boardConfigured(companionId) : connector === 'mail' ? this.#mail()?.configured(companionId)
      : this.#minecraft()?.configured(companionId);
    if (!configured) throw new ConnectorError('CONNECTOR_UNAVAILABLE', 409);
    this.#db.prepare(`INSERT INTO connector_settings(companion_id, connector, enabled, updated_at) VALUES(?,?,?,?)
      ON CONFLICT(companion_id, connector) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at`)
      .run(companionId, connector, enabled ? 1 : 0, this.#now());
    return this.list(companionId);
  }

  // Chat client tokens (#118). The new token is returned once, next to the refreshed list; it is never stored or listed.
  chatTokenCreate(companionId, label) {
    if (!this.#chatTokens) throw new ConnectorError('CONNECTOR_UNAVAILABLE', 409);
    const { id, token } = this.#chatTokens.create(companionId, label);
    return { ...this.list(companionId), created: { id, token } };
  }
  chatTokenRevoke(companionId, id) {
    if (!this.#chatTokens) throw new ConnectorError('CONNECTOR_UNAVAILABLE', 409);
    this.#chatTokens.revoke(companionId, id);
    return this.list(companionId);
  }

  // Minecraft online mode (#68): forget the companion's Microsoft sign-in (its cached tokens); a new code follows.
  async minecraftSignOut(companionId) {
    const minecraft = this.#minecraft();
    if (!minecraft?.configured(companionId) || minecraft.status(companionId)?.auth !== 'microsoft') throw new ConnectorError('CONNECTOR_UNAVAILABLE', 409);
    await minecraft.signOut(companionId);
    return this.list(companionId);
  }

  // A turn's tool filter: drops the tools of switched-off connectors.
  toolFilter(companionId) {
    const bridge = this.#github(), board = this.boardOn(companionId), github = bridge ? bridge.linked(companionId) : true,
      mail = this.#mail() ? this.mailOn(companionId) : true;
    let studio = !this.#studioMember;
    try { if (this.#studioMember) studio = Boolean(this.#studioMember(companionId)); } catch { /* not a member this turn */ }
    if (board && github && mail && studio) return null;
    return name => (board || (!name.startsWith('mcp__board__') && name !== 'mcp__files__attach_to_board'))
      && (github || !name.startsWith('mcp__scheduler__github_')) && (mail || !name.startsWith('mcp__scheduler__mail_'))
      && (studio || !name.startsWith('mcp__scheduler__studio_calendar_'));
  }
}
