import { clockMinutes, formatRosterTime, formatWeeklyRoster, minutesPerDay, readWeeklyRoster, weekdays } from '../weeklyRoster.mjs';

const defaultRoster = '周一至周日 07:00-19:00';
const blankSlot = { days: [], start: null, end: null };

function slotMarkup({ days, start, end }) {
  const allDay = start === 0 && end === minutesPerDay;
  const startValue = start == null ? '' : formatRosterTime(start);
  const endValue = end == null ? '' : formatRosterTime(end % minutesPerDay);
  return `<div class="a-roster-slot" data-roster-slot>
    <div class="a-roster-days" role="group" aria-label="作业星期">
      ${[...weekdays].map((day, i) => `<label><input type="checkbox" data-roster-day value="${i}" ${days.includes(i) ? 'checked' : ''}>周${day}</label>`).join('')}
    </div>
    <div class="a-roster-times">
      <label><input type="checkbox" data-roster-all-day ${allDay ? 'checked' : ''}>全天</label>
      <div class="a-roster-time-fields" data-roster-time-fields>
        <label>开始 <input type="time" data-roster-start value="${startValue}"></label>
        <label>结束 <input type="time" data-roster-end value="${endValue}"></label>
        <span class="muted small" data-roster-overnight hidden>次日结束</span>
      </div>
      <button class="cmd tiny" type="button" data-roster-remove>移除</button>
    </div>
  </div>`;
}

export function mountRosterForm(container, storedRoster = defaultRoster) {
  const savedSlots = readWeeklyRoster(storedRoster);
  const initialSlots = savedSlots?.length ? savedSlots : [savedSlots ? readWeeklyRoster(defaultRoster)[0] : blankSlot];
  let changed = false;
  container.innerHTML = `<fieldset class="a-roster-form">
    <legend>每周排班档期</legend>
    <div class="a-roster-head">
      <span class="muted small">北京时间 · 每周重复</span>
      <label><input type="checkbox" data-roster-paused ${savedSlots?.length === 0 ? 'checked' : ''}>暂停排班</label>
    </div>
    <div data-roster-active>
      <div data-roster-rows>${initialSlots.map(slotMarkup).join('')}</div>
      <button class="cmd tiny" type="button" data-roster-add>+ 添加时段</button>
    </div>
    ${savedSlots ? '' : '<div class="muted small">旧排班格式无法识别。如需更新，请重新选择星期和时段。</div>'}
  </fieldset>`;

  const paused = container.querySelector('[data-roster-paused]');
  const active = container.querySelector('[data-roster-active]');
  const rows = container.querySelector('[data-roster-rows]');
  const slots = () => [...rows.querySelectorAll('[data-roster-slot]')];

  function updateControls() {
    active.hidden = paused.checked;
    const allSlots = slots();
    for (const row of allSlots) {
      const allDay = row.querySelector('[data-roster-all-day]').checked;
      const start = row.querySelector('[data-roster-start]');
      const end = row.querySelector('[data-roster-end]');
      row.querySelector('[data-roster-time-fields]').hidden = allDay;
      row.querySelector('[data-roster-overnight]').hidden = !(start.value && end.value && end.value < start.value);
      row.querySelector('[data-roster-remove]').hidden = allSlots.length === 1;
    }
  }

  container.addEventListener('input', () => {
    changed = true;
    updateControls();
  });
  container.addEventListener('click', (event) => {
    if (event.target.closest('[data-roster-add]')) {
      rows.insertAdjacentHTML('beforeend', slotMarkup(blankSlot));
      slots().at(-1).querySelector('[data-roster-day]').focus();
    } else if (event.target.closest('[data-roster-remove]')) {
      event.target.closest('[data-roster-slot]').remove();
      container.querySelector('[data-roster-add]').focus();
    } else {
      return;
    }
    changed = true;
    updateControls();
  });
  updateControls();

  return function readForm() {
    if (!changed) return savedSlots ? storedRoster : undefined;
    if (paused.checked) return formatWeeklyRoster([]);
    const selected = slots().map((row, i) => {
      const days = [...row.querySelectorAll('[data-roster-day]:checked')].map((input) => Number(input.value));
      const allDay = row.querySelector('[data-roster-all-day]').checked;
      const startInput = row.querySelector('[data-roster-start]');
      const endInput = row.querySelector('[data-roster-end]');
      const start = allDay ? 0 : clockMinutes(startInput.value);
      const end = allDay ? minutesPerDay : clockMinutes(endInput.value);
      if (!days.length) throw Object.assign(new Error(`请选择第 ${i + 1} 个时段的作业星期`), { control: row.querySelector('[data-roster-day]') });
      if (start == null || end == null) {
        throw Object.assign(new Error(`请填写第 ${i + 1} 个时段的开始和结束时间`), { control: start == null ? startInput : endInput });
      }
      if (start === end) {
        throw Object.assign(new Error(`第 ${i + 1} 个时段的开始和结束时间相同。如需排班一整天，请勾选「全天」`), { control: endInput });
      }
      return { days, start, end };
    });
    const roster = formatWeeklyRoster(selected);
    if (roster.length > 48) throw new Error('排班组合过长，请合并使用相同时段的星期或减少时段');
    return roster;
  };
}
