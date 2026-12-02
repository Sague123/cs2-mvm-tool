// Панель «Киллфид»: киллфид для POV через mirv_deathmsg (HLAE).
'use strict';

(() => {
	const LIFETIME_PERSIST = 999;

	function players() {
		const map = new Map();
		for (const p of app.timeline.players || []) if (p.steamid && p.steamid !== '0') map.set(p.steamid, p.name);
		for (const e of app.events) {
			if (e.name !== 'player_death' || !e.data) continue;
			for (const k of ['attacker_info', 'victim_info']) {
				const i = e.data[k];
				if (i && i.steamId && i.steamId !== '0' && !map.has(i.steamId)) map.set(i.steamId, i.name || i.steamId);
			}
		}
		return [...map.entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
	}

	function refreshPlayers() {
		const sel = $('kfPlayer');
		const cur = sel.value;
		const list = players();
		const existing = [...sel.options].slice(1).map((o) => o.value).join(',');
		if (existing === list.map((p) => p[0]).join(',')) return;
		sel.length = 1;
		for (const [id, name] of list) sel.add(new Option(`${name} (${id})`, id));
		if (list.some((p) => p[0] === cur)) sel.value = cur;
	}

	for (const t of ['snapshot', 'gameEvent', 'tabShown']) bus.addEventListener(t, refreshPlayers);

	// Последний игрок, выбранный в фильтре таймлайна, предлагаем и здесь.
	$('playerFilter').addEventListener('change', () => {
		const name = $('playerFilter').value;
		const found = players().find((p) => p[1] === name);
		if (found) $('kfPlayer').value = found[0];
	});

	app.primeEnabled = () => $('kfPrime').checked && app.killfeedActive === true;

	function run(cmds) {
		for (const cmd of cmds) {
			if (!send({ type: 'exec', cmd })) return false;
			log(`> ${cmd}`);
		}
		return true;
	}

	function buildCommands() {
		const id = $('kfPlayer').value;
		const x = id ? `x${id}` : null;
		const cmds = ['mirv_deathmsg filter clear'];
		if (x) {
			// Правила проверяются по порядку: подходящее правило с lastRule=1 останавливает проверку.
			cmds.push(`mirv_deathmsg filter add attackerMatch=${x} block=0 lastRule=1`);
			if ($('kfDeaths').checked) cmds.push(`mirv_deathmsg filter add victimMatch=${x} block=0 lastRule=1`);
			if ($('kfAssists').checked) cmds.push(`mirv_deathmsg filter add assisterMatch=${x} block=0 lastRule=1`);
			cmds.push('mirv_deathmsg filter add block=1');
		}
		cmds.push(x && $('kfHighlight').checked ? `mirv_deathmsg localPlayer ${x}` : 'mirv_deathmsg localPlayer default');
		// lifetimeMod — множитель для «своего» игрока, его не трогаем.
		cmds.push($('kfPersist').checked ? `mirv_deathmsg lifetime ${LIFETIME_PERSIST}` : 'mirv_deathmsg lifetime default');
		cmds.push('mirv_deathmsg clear');
		return cmds;
	}

	$('kfApply').addEventListener('click', () => {
		if (!app.hlaeConnected) {
			log('HLAE не подключён', 'err');
			return;
		}
		if (run(buildCommands())) {
			send({ type: 'config', clearDeathmsgOnRoundStart: $('kfRoundClear').checked });
			app.killfeedActive = true;
			log('Киллфид настроен', 'out');
		}
	});

	$('kfReset').addEventListener('click', () => {
		const ok = run([
			'mirv_deathmsg filter clear',
			'mirv_deathmsg localPlayer default',
			'mirv_deathmsg lifetime default',
			'mirv_deathmsg lifetimeMod default'
		]);
		if (ok) {
			send({ type: 'config', clearDeathmsgOnRoundStart: false });
			app.killfeedActive = false;
			log('Киллфид как в игре', 'out');
		}
	});
})();
