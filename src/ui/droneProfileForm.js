import { deviceModels, profileFieldError, profileNumbers, profileText } from '../droneProfileFields.mjs';
import { mountRosterForm } from './rosterForm.js';

const services = [['lift', '吊运'], ['spray', '打药'], ['spread', '撒肥']];
const unrestricted = '全区适飞走廊';

function escape(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function textField(field, value, { label = profileText[field].label, type = 'text', placeholder = '', readOnly = false } = {}) {
  const { max, required } = profileText[field];
  return `<label>${label}${required ? ' *' : ''}<input name="${field}" type="${type}" maxlength="${max}" value="${escape(value)}"
    placeholder="${escape(placeholder)}" ${readOnly ? 'readonly' : ''} aria-describedby="af-error"></label>`;
}

function numberField(field, value, unit = '') {
  const { label, min, max, decimals } = profileNumbers[field];
  return `<label>${label}${unit && ` (${unit})`} *<input name="${field}" type="number" min="${min}" max="${max}" step="${10 ** -decimals}"
    value="${escape(value)}" aria-describedby="af-error"></label>`;
}

function options(items, selected) {
  return items.map(([value, label]) => `<option value="${escape(value)}" ${selected === value ? 'selected' : ''}>${escape(label)}</option>`).join('');
}

export function openDroneProfileForm({ modal, box, existing, ports, onSaved }) {
  const model = existing?.model ?? deviceModels[0].name;
  const modelItems = deviceModels.map((item) => [item.name, item.name]);
  if (!deviceModels.some((item) => item.name === model)) modelItems.push([model, `${model}（现有档案）`]);
  const portItems = ports.map(({ id, name }) => [id, `${id} · ${name}`]);
  const homePort = existing ? existing.homePort ?? '' : (ports.find((port) => port.id === 'P04') ?? ports[0])?.id ?? '';
  if (!homePort) portItems.unshift(['', '请选择常驻起降点']);
  if (homePort && !portItems.some(([id]) => id === homePort)) portItems.push([homePort, `${homePort}（现有档案）`]);
  const existingServices = String(existing?.serviceTypes ?? 'lift,spray,spread').split(/[,，、\s]+/);

  box.innerHTML = `<form id="af-form" novalidate>
    <div class="wb-head">
      <div>
        <h3 style="margin:0;color:#fff;font-size:16px">${existing ? `编辑设备档案 · ${escape(existing.droneId)}` : '录入飞手与无人机'}</h3>
        <div class="muted small" style="margin-top:3px">${existing ? '保存后，调度使用更新后的设备档案。' : '新设备提交后进入 A 岗待评估队列。'}</div>
      </div>
      <button type="button" class="cmd tiny warn" data-af-close>关闭 ✕</button>
    </div>
    <div class="a-form-grid">
      ${textField('pilotName', existing?.pilotName, { placeholder: '如：王师傅' })}
      ${textField('pilotPhone', existing?.pilotPhone, { type: 'tel', placeholder: '手机号或带区号的座机' })}
      ${textField('droneId', existing?.droneId, { label: existing ? '无人机编号' : '无人机编号（留空自动分配）', placeholder: '如：D13', readOnly: !!existing })}
      <label>机型 *<select name="model" aria-describedby="af-error">${options(modelItems, model)}</select></label>
      ${numberField('maxPayloadKg', existing?.maxPayloadKg ?? 50, 'kg')}
      ${numberField('radiusKm', existing?.radiusKm ?? 3.5, 'km')}
      <label>常驻起降点 *<select name="homePort" aria-describedby="af-error">${options(portItems, homePort)}</select></label>
      <label>空域权限 *<input name="airspaceZone" maxlength="32" list="af-air-options" value="${escape(existing?.airspaceZone ?? unrestricted)}"
        placeholder="全区适飞走廊，或 P04、P05" aria-describedby="af-error">
        <datalist id="af-air-options"><option value="${unrestricted}"></option><option value="停飞"></option></datalist>
      </label>
      ${numberField('batteryCycles', existing?.batteryCycles ?? 0, '次')}
      ${textField('insuranceExpiry', existing?.insuranceExpiry, { type: 'date' })}
      ${textField('lastMaint', existing?.lastMaint, { type: 'date' })}
      ${textField('preferredRoutes', existing?.preferredRoutes)}
      ${numberField('unitCost', existing?.unitCost ?? 22, '元')}
    </div>
    <fieldset class="a-roster-form" data-af-services>
      <legend>服务类型 *</legend>
      <div class="a-roster-days">
        ${services.map(([id, label]) => `<label><input type="checkbox" name="serviceTypes" value="${id}"
          ${existingServices.includes(id) || existingServices.includes(label) ? 'checked' : ''}>${label}</label>`).join('')}
      </div>
    </fieldset>
    <div id="af-roster"></div>
    <div id="af-error" role="alert" style="color:#ff8a96;font-size:12px;margin-bottom:8px"></div>
    <div style="display:flex;gap:10px;justify-content:flex-end">
      <button type="button" class="cmd tiny" data-af-close>取消</button>
      <button type="submit" class="ctrl small go" style="padding:8px 20px">${existing ? '保存档案变更' : '提交进入待评估队列'}</button>
    </div>
  </form>`;

  const form = box.querySelector('form');
  const errorMessage = form.querySelector('#af-error');
  const saveButton = form.querySelector('[type="submit"]');
  const roster = form.querySelector('#af-roster');
  const readRoster = mountRosterForm(roster, existing?.weeklySlots ?? (existing ? '' : undefined));
  const modelInput = form.elements.namedItem('model');
  const capacity = form.elements.namedItem('maxPayloadKg');
  let previousModel = modelInput.value;
  let invalidField;

  const read = () => {
    const data = new FormData(form);
    return { ...Object.fromEntries([...data].map(([key, value]) => [key, value.trim()])), serviceTypes: data.getAll('serviceTypes').join(',') };
  };
  const initial = read();

  function clearError() {
    invalidField?.removeAttribute('aria-invalid');
    invalidField?.setCustomValidity('');
    invalidField = null;
    errorMessage.textContent = '';
  }

  function showError(field, message, control) {
    clearError();
    invalidField = control || (field && form.querySelector(field === 'weeklySlots' ? '#af-roster input' : `[name="${CSS.escape(field)}"]`));
    invalidField?.setAttribute('aria-invalid', 'true');
    errorMessage.textContent = message;
    if (invalidField && !invalidField.readOnly) {
      invalidField.setCustomValidity(message);
      invalidField.reportValidity();
    } else {
      errorMessage.scrollIntoView({ block: 'nearest' });
    }
  }

  form.querySelectorAll('[data-af-close]').forEach((button) => button.addEventListener('click', () => modal.classList.remove('open')));
  form.addEventListener('input', clearError);
  modelInput.addEventListener('change', () => {
    const prior = deviceModels.find((item) => item.name === previousModel);
    const next = deviceModels.find((item) => item.name === modelInput.value);
    if (next && (!capacity.value || Number(capacity.value) === prior?.payload)) capacity.value = String(next.payload);
    previousModel = modelInput.value;
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saveButton.disabled) return;
    clearError();

    const draft = read();
    const payload = existing ? { droneId: existing.droneId } : {};
    for (const [field, value] of Object.entries(draft)) {
      const input = form.elements.namedItem(field);
      if (input?.validity?.badInput) return showError(field, '请输入有效的数值或日期');
      if (existing && value === initial[field]) continue;
      const error = profileFieldError(field, value);
      if (error) return showError(field, error);
      if (field === 'serviceTypes' && !value) return showError(field, '请至少选择一项服务类型');
      if (field === 'airspaceZone' && !value) return showError(field, '请填写空域权限');
      payload[field] = Object.hasOwn(profileNumbers, field) ? Number(value) : value;
    }
    try {
      const weeklySlots = readRoster();
      if (!existing || weeklySlots !== existing.weeklySlots) payload.weeklySlots = weeklySlots;
    } catch (error) {
      return showError('weeklySlots', error.message, error.control);
    }

    saveButton.disabled = true;
    try {
      const res = await fetch(existing ? '/api/a/drone/save' : '/api/a/drone/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await res.json();
      if (!res.ok || result.error) return showError(result.field, result.error || '保存失败');
      if (form.isConnected) modal.classList.remove('open');
      await onSaved();
    } catch (error) {
      showError(null, error.message || '保存失败');
    } finally {
      saveButton.disabled = false;
    }
  });
  modal.classList.add('open');
}
