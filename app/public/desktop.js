// Десктоп-версия (Electron): окно поверх игры, прозрачность, компактный режим.
// В обычном браузере window.mvmDesktop нет — модуль ничего не делает.
'use strict';

(() => {
	const d = window.mvmDesktop;
	if (!d) return;
	app.desktop = true;
	document.body.classList.add('is-desktop');
	$('desktopControls').classList.remove('hidden');

	let compact = null; // неизвестно до первого состояния

	function applyState(s) {
		$('dkTop').checked = !!s.top;
		if (document.activeElement !== $('dkOpacity')) $('dkOpacity').value = s.opacity;
		$('dkCompact').classList.toggle('active', !!s.compact);
		document.body.classList.toggle('compact-mode', !!s.compact);
		const first = compact === null;
		if (compact !== s.compact) {
			compact = !!s.compact;
			// При запуске раскладка уже восстановлена из сохранённой — не трогаем.
			if (!first) {
				if (compact) app.enterCompact();
				else app.exitCompact();
			}
		}
	}

	d.getState().then(applyState);
	d.onState(applyState);

	$('dkTop').addEventListener('change', () => d.setTop($('dkTop').checked));
	$('dkOpacity').addEventListener('input', () => d.setOpacity($('dkOpacity').value));
	$('dkCompact').addEventListener('click', () => d.setCompact(!compact));
	$('dkSolo').addEventListener('click', () => d.hideMain());
	$('dkHide').addEventListener('click', () => d.hideAll());
})();
