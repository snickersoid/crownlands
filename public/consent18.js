/* Предупреждение о рисках и 18+ перед входом в игру. Без имён и без оферты.
   Подключение: <script src="consent18.js" defer></script>
   Согласие хранится только на устройстве игрока (и в Telegram CloudStorage, если доступно). */
(function () {
  'use strict';
  var KEY = 'crown18_v1';
  var T = {
    ru: { title: 'Перед началом', items: ['Это игра и развлечение, а не способ заработка и не инвестиция.', 'Всё потраченное, поставленное или вложенное можно потерять.', 'Токены и игровые предметы могут полностью обесцениться.', 'Операции в блокчейне отменить нельзя.', 'Вы участвуете добровольно и сами отвечаете за свои решения.', 'Проверьте, что это разрешено законом вашей страны. Налоги платите сами.'], check: 'Мне есть 18 лет. Я прочитал(а) предупреждение и участвую по своей воле.', ok: 'Продолжить', no: 'Выйти', bye: 'Игра доступна только после согласия. Если у вас здесь остался баланс, напишите на ' },
    uk: { title: 'Перед початком', items: ['Це гра та розвага, а не спосіб заробітку і не інвестиція.', 'Усе витрачене, поставлене чи вкладене можна втратити.', 'Токени та ігрові предмети можуть повністю знецінитися.', 'Операції в блокчейні скасувати неможливо.', 'Ви берете участь добровільно і самі відповідаєте за свої рішення.', 'Перевірте, що це дозволено законом вашої країни. Податки сплачуєте самі.'], check: 'Мені є 18 років. Я прочитав(ла) попередження і беру участь з власної волі.', ok: 'Продовжити', no: 'Вийти', bye: 'Гра доступна лише після згоди. Якщо у вас тут залишився баланс, напишіть на ' },
    en: { title: 'Before you start', items: ['This is a game for entertainment, not a way to make money and not an investment.', 'Anything you spend, stake or deposit can be lost.', 'Tokens and game items may lose all value.', 'Blockchain transactions cannot be reversed.', 'You take part voluntarily and you are responsible for your own decisions.', 'Check that this is legal where you live. You pay your own taxes.'], check: 'I am 18 or older. I have read the warning and take part of my own free will.', ok: 'Continue', no: 'Exit', bye: 'The game is available only after you agree. If you still have a balance here, write to ' }
  };
  var MAIL = 'hificrownville@gmail.com';
  var tg = window.Telegram && window.Telegram.WebApp;

  function lang() {
    var l = '';
    try { l = tg.initDataUnsafe.user.language_code; } catch (e) {}
    l = String(l || navigator.language || 'en').slice(0, 2).toLowerCase();
    return T[l] ? l : 'en';
  }
  function stored() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function remember() {
    var v = new Date().toISOString();
    try { localStorage.setItem(KEY, v); } catch (e) {}
    try { tg.CloudStorage.setItem(KEY, v); } catch (e) {}
  }
  function el(tag, css, text) {
    var n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text) n.textContent = text;
    return n;
  }
  function show() {
    if (document.getElementById(KEY)) return;
    var t = T[lang()];
    var back = el('div', 'position:fixed;inset:0;z-index:2147483647;background:rgba(10,8,14,.96);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;touch-action:pan-y;font:15px/1.4 system-ui,sans-serif;color:#f3ead9');
    back.id = KEY;
    back.setAttribute('role', 'dialog');
    back.setAttribute('aria-modal', 'true');
    ['pointerdown', 'pointerup', 'click', 'touchstart', 'touchend', 'keydown', 'keyup', 'wheel'].forEach(function (ev) {
      back.addEventListener(ev, function (e) { e.stopPropagation(); });
    });
    var box = el('div', 'max-width:420px;width:100%;max-height:100%;overflow:auto;background:#1c1622;border:1px solid #8a6d3b;border-radius:14px;padding:16px;box-sizing:border-box');
    box.appendChild(el('div', 'font-size:19px;font-weight:700;margin-bottom:8px', t.title + ' · 18+'));
    var ul = el('ul', 'margin:0 0 12px;padding-left:18px');
    t.items.forEach(function (s) { ul.appendChild(el('li', 'margin-bottom:4px', s)); });
    box.appendChild(ul);
    var label = el('label', 'display:flex;gap:10px;align-items:flex-start;margin-bottom:12px;cursor:pointer');
    var cb = el('input', 'width:22px;height:22px;flex:0 0 auto;margin:0');
    cb.type = 'checkbox';
    label.appendChild(cb);
    label.appendChild(el('span', '', t.check));
    box.appendChild(label);
    var ok = el('button', 'width:100%;padding:12px;border:0;border-radius:10px;background:#c9a24b;color:#1c1408;font:700 16px system-ui,sans-serif;opacity:.4', t.ok);
    ok.type = 'button';
    ok.disabled = true;
    cb.addEventListener('change', function () { ok.disabled = !cb.checked; ok.style.opacity = cb.checked ? '1' : '.4'; });
    ok.addEventListener('click', function () { if (!cb.checked) return; remember(); back.remove(); });
    box.appendChild(ok);
    var no = el('button', 'width:100%;margin-top:8px;padding:10px;border:1px solid #5a4d66;border-radius:10px;background:transparent;color:#cbbfd6;font:14px system-ui,sans-serif', t.no);
    no.type = 'button';
    var bye = el('div', 'display:none;margin-top:10px;font-size:13px;color:#cbbfd6', t.bye + MAIL);
    no.addEventListener('click', function () { bye.style.display = 'block'; });
    box.appendChild(no);
    box.appendChild(bye);
    back.appendChild(box);
    document.body.appendChild(back);
  }
  function start() {
    if (stored()) return;
    var asked = false;
    function ask() { if (!asked) { asked = true; show(); } }
    try {
      tg.CloudStorage.getItem(KEY, function (err, v) {
        if (!err && v) { asked = true; try { localStorage.setItem(KEY, v); } catch (e) {} } else ask();
      });
      setTimeout(ask, 1500);
    } catch (e) { ask(); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
