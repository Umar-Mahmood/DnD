// Players tab: who is at the table, who is online, who is the GM.
export function init(ctx) {
  const { el, ui, bus } = ctx;
  ui.stylesheet('/css/modules/players.css');
  const body = ui.section('players', { id: 'list', order: 10, title: 'Adventurers' });
  ui.tab('players', { label: 'Players', order: 40, icon: '⚔' });

  const list = el('ul', { class: 'list players-list' });
  body.append(list);

  function render(players) {
    ui.clear(list);
    const sorted = [...players].sort((a, b) => (b.role === 'gm') - (a.role === 'gm') || b.online - a.online || a.name.localeCompare(b.name));
    for (const p of sorted) {
      const isMe = p.id === ctx.me?.id;
      list.append(
        el(
          'li',
          { class: `row player${p.online ? ' online' : ''}` },
          el('span', { class: 'presence-dot', title: p.online ? 'Online' : 'Offline' }),
          el('span', { class: 'row-main player-name', text: p.name }, isMe ? el('span', { class: 'you', text: ' (you)' }) : null),
          p.role === 'gm' ? el('span', { class: 'gm-tag', text: 'GM' }) : null
        )
      );
    }
    const online = players.filter((p) => p.online).length;
    ui.tab('players', { label: `Players (${online})` });
  }

  render(ctx.players);
  bus.on('room:presence', render);
}
