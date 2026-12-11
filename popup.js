const DEFAULT_START = "09:30";
const DEFAULT_END = "18:30";
// 分周多键存储：每周一个键，避免单个键过大触发 sync 配额限制（单键 8KB）
const STORAGE_PREFIX = "ox_times_v1";
const META_KEY = `${STORAGE_PREFIX}:meta`; // { defaults, target }
const weekStorageKey = (mon) => `${STORAGE_PREFIX}:${mon}`;
const DEFAULT_TARGET = 11.0;

function pad2(n) {
  return n.toString().padStart(2, "0");
}
function timeToHour(t) {
  if (!t || !isValidTime(t)) return null;
  const [h, m] = t.split(":").map(Number);
  return h + m / 60;
}
function hourToTime(h) {
  let total = Math.round(h * 60);
  total = ((total % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}
// 必须为 4 位：小时 00~23、分钟 00~59
function isValidTime(v) {
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return false;
  return Number(m[1]) <= 23 && Number(m[2]) <= 59;
}
// 输入中只过滤非法字符；纯数字满 4 位才自动补冒号：0919 → 09:19
function normalizeTime(raw) {
  const v = raw.trim();
  if (v.includes(":")) return v.replace(/[^\d:]/g, "");
  const digits = v.replace(/\D/g, "").slice(0, 4);
  return digits.length === 4 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : digits;
}
// 不足 4 位时前置补 0（失焦时执行）：930 → 09:30，19 → 00:19，9:30 → 09:30，09:3 → 09:03
function padTime(raw) {
  const v = (raw ?? "").trim();
  if (!v) return v;
  if (v.includes(":")) {
    const [h = "", m = ""] = v.split(":");
    if (h.length > 2 || m.length > 2) return v;
    return `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;
  }
  const digits = v.replace(/\D/g, "");
  if (!digits || digits.length > 4) return v;
  const d = digits.padStart(4, "0");
  return `${d.slice(0, 2)}:${d.slice(2)}`;
}
// 超出范围则置为范围内最大值：25:30 → 23:30，09:75 → 09:59
function clampTime(v) {
  const m = /^(\d{2}):(\d{2})$/.exec(v ?? "");
  if (!m) return v;
  return `${pad2(Math.min(Number(m[1]), 23))}:${pad2(Math.min(Number(m[2]), 59))}`;
}
// ±分钟，自动进位/借位小时并跨天回绕：09:59 +1 → 10:00，00:00 -1 → 23:59
function stepTime(v, deltaMin, base = DEFAULT_START) {
  let total;
  if (isValidTime(v)) {
    const [h, m] = v.split(":").map(Number);
    total = h * 60 + m;
  } else {
    total = timeToHour(base) * 60;
  }
  total = (((total + deltaMin) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

function getMonday(d) {
  const date = new Date(d);
  const day = date.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  date.setDate(date.getDate() + diff);
  date.setHours(0, 0, 0, 0);
  return date;
}
function dateKey(d) {
  const y = d.getFullYear();
  const m = (d.getMonth() + 1).toString().padStart(2, "0");
  const day = d.getDate().toString().padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function weekKey(dateObj) {
  const mon = getMonday(dateObj);
  return dateKey(mon);
}
function weekDaysFromMonday(monStr) {
  const [y, m, dd] = monStr.split("-").map(Number);
  const monday = new Date(y, m - 1, dd);
  const list = [];
  for (let i = 0; i < 7; i++) {
    const dt = new Date(monday);
    dt.setDate(monday.getDate() + i);
    const w = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"][i];
    list.push({ d: dateKey(dt), w, weekend: i >= 5 });
  }
  return list;
}
function isoWeekInfo(monStr) {
  const [y, m, dd] = monStr.split("-").map(Number);
  const date = new Date(y, m - 1, dd);
  // ISO 8601 周数与周年：以周四所在年份为准
  const target = new Date(date.valueOf());
  const dayNr = (date.getDay() + 6) % 7;
  target.setDate(target.getDate() - dayNr + 3);
  const firstThursday = new Date(target.getFullYear(), 0, 4);
  const firstDayNr = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDayNr + 3);
  return {
    year: target.getFullYear(),
    week: 1 + Math.round((target - firstThursday) / (7 * 24 * 3600 * 1000))
  };
}

// 默认上下班时间：start 参与计算；end 仅作预填显示，确认后才记录
// 未设置过时用出厂默认（18:30）；用户主动清空则保持不设默认
function getDefaults(all) {
  const d = all.defaults ?? {};
  const endUnset = d.end === undefined || d.end === null;
  return {
    start: clampTime(d.start) || DEFAULT_START,
    end: endUnset ? DEFAULT_END : (clampTime(d.end) || "")
  };
}

function weekDataFor(all, monStr) {
  const def = getDefaults(all);
  return weekDaysFromMonday(monStr)
    .filter(x => !x.weekend)
    .map(x => {
      const stored = (all.weeks[monStr] ?? []).find(r => r.date === x.d);
      // touched 记录用户是否手动改过该格的上下班时间；
      // 旧数据没有该标记，一律视为已修改（固定值，不受默认值影响）
      const touched = stored
        ? (stored.touched ?? { start: true, end: true })
        : { start: false, end: false };
      const row = stored ?? { date: x.d, week: x.w, status: "normal" };
      return {
        ...row,
        touched,
        // 未修改过的格子跟随当前默认值；已修改的用存储值（超范围钳制到最大值）
        start: touched.start ? (clampTime(row.start) || def.start) : def.start,
        end: touched.end ? clampTime(row.end) : ""
      };
    });
}

async function loadAll() {
  const items = await chrome.storage.sync.get(null);
  const all = {
    weeks: {},
    defaults: items[META_KEY]?.defaults ?? {},
    target: items[META_KEY]?.target ?? DEFAULT_TARGET
  };
  for (const [k, v] of Object.entries(items)) {
    if (k.startsWith(`${STORAGE_PREFIX}:`) && k !== META_KEY) {
      all.weeks[k.slice(STORAGE_PREFIX.length + 1)] = v;
    }
  }
  return all;
}
async function saveAll(obj) {
  const weeks = obj.weeks ?? {};
  const updates = {
    [META_KEY]: { defaults: obj.defaults ?? {}, target: obj.target ?? DEFAULT_TARGET }
  };
  for (const [mon, arr] of Object.entries(weeks)) {
    updates[weekStorageKey(mon)] = arr;
  }
  await chrome.storage.sync.set(updates);
  // 删除 weeks 中已不存在的周（如重置本周），避免残留脏数据
  const items = await chrome.storage.sync.get(null);
  const stale = Object.keys(items).filter(
    k => k.startsWith(`${STORAGE_PREFIX}:`) && k !== META_KEY && !(k.slice(STORAGE_PREFIX.length + 1) in weeks)
  );
  if (stale.length) await chrome.storage.sync.remove(stale);
}

// 小数点后最多 1 位：直接截断，不四舍五入（9.35 → 9.3）
function limit1(v) {
  return Math.trunc(Number(v.toFixed(6)) * 10) / 10;
}
// 显示用：最多 1 位小数，末尾的 .0 省略：55.0 → 55
function fmtHour(v) {
  return String(limit1(v));
}
function calcRow(row) {
  if (row.status === "halfLeave" || row.status === "leave") return null;
  const s = row.start || DEFAULT_START;
  const e = row.end;
  const sh = timeToHour(s);
  const eh = timeToHour(e);
  if (sh == null || eh == null) return null;
  let h = eh - sh;
  if (h < 0) h += 24; // 下班早于上班视为次日
  return h; // 保留原始精度参与累加，显示时再截断
}

let currentWeekKey = weekKey(new Date());
const todayStr = dateKey(new Date());

async function render() {
  const allData = await loadAll();
  const defaults = getDefaults(allData);
  const weekList = weekDaysFromMonday(currentWeekKey);
  const weekData = weekDataFor(allData, currentWeekKey);
  const target = limit1(Number(allData.target ?? DEFAULT_TARGET) || 0);
  document.getElementById("targetInput").value = target;
  document.getElementById("defStart").value = defaults.start;
  document.getElementById("defEnd").value = defaults.end;
  const weekInfo = isoWeekInfo(currentWeekKey);
  document.getElementById("weekLabel").innerText = `${weekInfo.year}第${weekInfo.week}周`;

  const tb = document.getElementById("tb");
  tb.innerHTML = "";
  let totalHour = 0;
  let shouldCountDay = 0;
  let finishedDayCount = 0;
  // 每周独立计算：本周内前面有完整工时记录时，后续未填的工作日才显示建议
  const suggestableDates = new Set();
  let priorFinished = false;

  // 先统计，得到建议下班时间
  weekData.forEach(row => {
    if (!row.start) row.start = defaults.start;
    const h = calcRow(row);
    if (row.status === "halfLeave") shouldCountDay += 0.5;
    else if (row.status !== "leave") shouldCountDay += 1;
    if (h !== null) {
      totalHour += h;
      finishedDayCount += 1;
      priorFinished = true;
    } else if (row.status === "normal" && priorFinished) {
      suggestableDates.add(row.date);
    }
  });

  const totalTarget = target * shouldCountDay;
  const avg = finishedDayCount > 0 ? totalHour / finishedDayCount : 0;
  const needRemain = totalTarget - totalHour;
  let suggestEndStr = "";
  let suggestNextDay = false;
  if (suggestableDates.size > 0 && needRemain > 0 && shouldCountDay > 0) {
    const perNeed = needRemain / suggestableDates.size;
    const rawHour = timeToHour(defaults.start) + perNeed;
    suggestNextDay = rawHour >= 24;
    suggestEndStr = hourToTime(rawHour);
  }

  let weekdayIdx = 0; // 周六/日不占数据索引
  weekList.forEach((day, idx) => {
    if (day.weekend) {
      const tr = document.createElement("tr");
      tr.classList.add("weekend-row");
      tr.innerHTML = `
        <td>${day.d}</td>
        <td>${day.w}</td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
        <td></td>
      `;
      tb.appendChild(tr);
      return;
    }
    const row = weekData[weekdayIdx];
    const idxData = weekdayIdx;
    weekdayIdx += 1;
    if (!row.start) row.start = defaults.start;
    const tr = document.createElement("tr");
    if (row.date === todayStr) tr.classList.add("today-row");

    const h = calcRow(row);

    let statusClass = "";
    if (row.status === "halfLeave") statusClass = "text-orange";
    else if (row.status === "leave") statusClass = "text-gray";

    // 下班预填（不写存储、不计入工时）：建议优先，其次默认下班时间
    const suggest =
      row.status === "normal" && !row.end && suggestableDates.has(row.date) ? suggestEndStr : "";
    const defEnd = row.status === "normal" && !row.end && !suggest ? defaults.end : "";
    const prefill = suggest || defEnd;
    const prefillClass = suggest ? " is-suggest" : (defEnd ? " is-default" : "");
    const prefillTitle = suggest
      ? `建议下班时间 ${suggest}${suggestNextDay ? "（次日）" : ""}，确认后失焦或回车即记录`
      : (defEnd ? `默认下班时间 ${defEnd}，确认后失焦或回车即记录` : "");
    const stepBtns = `<span class="time-step"><button type="button" class="step-up" title="+1 分钟"></button><button type="button" class="step-down" title="-1 分钟"></button></span>`;
    tr.innerHTML = `
      <td>${row.date}</td>
      <td>${row.week}</td>
      <td><span class="time-wrap"><input type="text" inputmode="numeric" maxlength="5" placeholder="HH:MM" value="${row.start}" data-i="${idxData}" class="inp-start${row.start && !isValidTime(row.start) ? " invalid" : ""}">${stepBtns}</span></td>
      <td><span class="time-wrap"><input type="text" inputmode="numeric" maxlength="5" placeholder="HH:MM" value="${row.end || prefill}" data-i="${idxData}" class="inp-end${prefillClass}${row.end && !isValidTime(row.end) ? " invalid" : ""}"${prefillTitle ? ` title="${prefillTitle}"` : ""}>${stepBtns}</span></td>
      <td><span class="${statusClass}">
        <select data-i="${idxData}" class="sel-status">
          <option value="normal" ${row.status==="normal"?"selected":""}>正常</option>
          <option value="halfLeave" ${row.status==="halfLeave"?"selected":""}>0.5天假</option>
          <option value="leave" ${row.status==="leave"?"selected":""}>1天假</option>
        </select>
        </span></td>
      <td>${h !== null ? fmtHour(h) : "-"}</td>
      <td><button class="row-reset" data-i="${idxData}" title="重置该行">重置</button></td>
    `;
    tb.appendChild(tr);
  });

  const totalClass = totalHour >= totalTarget ? "text-green" : "text-red";
  const avgClass = avg >= target ? "text-green" : "text-red";

  document.getElementById("summary").innerHTML = `
    <div class="stat-grid">
      <div class="stat-item"><span class="stat-label">目标总工时(h):</span><span class="stat-value">${fmtHour(totalTarget)}</span></div>
      <div class="stat-item"><span class="stat-label">已累计工时(h):</span><span class="stat-value ${totalClass}">${fmtHour(totalHour)}</span></div>
      <div class="stat-item"><span class="stat-label">当前日均工时(h):</span><span class="stat-value ${avgClass}">${fmtHour(avg)}</span></div>
    </div>
  `;

  // 校验并标记：空视为合法；strict=true（失焦）时不完整也算非法
  function applyTimeValidity(el, strict) {
    const v = el.value.trim();
    const empty = v === "";
    const typing = !strict && !v.includes(":") && v.replace(/\D/g, "").length < 4;
    const valid = empty || isValidTime(v);
    el.classList.toggle("invalid", !empty && !typing && !valid);
    return valid;
  }

  // 任何数据变更都保存并整体重新计算
  async function saveRow(i, mutate) {
    const all = await loadAll();
    const weekArr = weekDataFor(all, currentWeekKey);
    mutate(weekArr[i]);
    all.weeks[currentWeekKey] = weekArr;
    await saveAll(all);
    render();
  }

  // 统一绑定时间输入：输入中过滤/钳制，失焦补 0 并提交，键盘上下键 ±1 分钟
  function bindTimeInput(el, commit) {
    el.oninput = () => {
      const norm = clampTime(normalizeTime(el.value));
      if (norm !== el.value) el.value = norm;
      applyTimeValidity(el, false);
    };
    el.onchange = () => {
      // 失焦：不足 4 位前置补 0，再做范围钳制
      const norm = clampTime(padTime(normalizeTime(el.value)));
      if (norm !== el.value) el.value = norm;
      if (!applyTimeValidity(el, true)) return; // 格式非法：保持标红，不保存
      commit();
    };
    el.onkeydown = (e) => {
      if (e.key === "Enter") {
        el.blur();
        return;
      }
      // 键盘上下键：±1 分钟（不立即保存，失焦/回车时记录，避免连续按键丢焦点）
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        el.value = stepTime(el.value, e.key === "ArrowUp" ? 1 : -1, defaults.start);
        applyTimeValidity(el, false);
      }
    };
  }

  document.querySelectorAll(".inp-start,.inp-end").forEach(el => {
    bindTimeInput(el, () => {
      const isStart = el.classList.contains("inp-start");
      const value = el.value.trim() || (isStart ? defaults.start : "");
      saveRow(Number(el.dataset.i), row => {
        // 手动改过这一格：此后不再跟随默认时间
        row.touched = { ...row.touched, [isStart ? "start" : "end"]: true };
        if (isStart) row.start = value;
        else row.end = value;
      });
    });
  });

  // 默认上下班时间：只保存默认值本身。
  // 未修改过的格子（含重置过的行）在读取时动态跟随默认值，无需改写任何记录
  async function saveDefaults(field, value) {
    const all = await loadAll();
    all.defaults = { ...getDefaults(all), [field]: value };
    await saveAll(all);
    render();
  }
  const defStartEl = document.getElementById("defStart");
  const defEndEl = document.getElementById("defEnd");
  bindTimeInput(defStartEl, () => {
    saveDefaults("start", defStartEl.value.trim() || DEFAULT_START);
  });
  bindTimeInput(defEndEl, () => {
    saveDefaults("end", defEndEl.value.trim());
  });

  // 输入框后的上下箭头：±1 分钟，自动进位/借位小时，点击即记录
  document.querySelectorAll(".time-step button").forEach(btn => {
    btn.onclick = () => {
      const inp = btn.closest(".time-wrap").querySelector("input");
      inp.value = stepTime(inp.value, btn.classList.contains("step-up") ? 1 : -1, defaults.start);
      inp.dispatchEvent(new Event("change"));
    };
  });

  document.querySelectorAll(".sel-status").forEach(el => {
    el.onchange = () => {
      const status = el.value;
      saveRow(Number(el.dataset.i), row => { row.status = status; });
    };
  });

  document.querySelectorAll(".row-reset").forEach(el => {
    el.onclick = () => {
      saveRow(Number(el.dataset.i), row => {
        row.start = defaults.start;
        row.end = "";
        row.status = "normal";
        // 重置后视为未修改，后续会继续跟随默认上下班时间
        row.touched = { start: false, end: false };
      });
    };
  });

  function parseWeekKey(k) {
    const [y, m, dd] = k.split("-").map(Number);
    return new Date(y, m - 1, dd);
  }
  document.getElementById("prevWeek").onclick = async () => {
    const d = parseWeekKey(currentWeekKey);
    d.setDate(d.getDate() - 7);
    currentWeekKey = weekKey(d);
    render();
  };
  document.getElementById("nextWeek").onclick = async () => {
    const d = parseWeekKey(currentWeekKey);
    d.setDate(d.getDate() + 7);
    const next = weekKey(d);
    if (next > weekKey(new Date())) return;
    currentWeekKey = next;
    render();
  };
  document.getElementById("resetWeek").onclick = async () => {
    if (!confirm("确认重置本周数据？此操作不可撤销。")) return;
    const all = await loadAll();
    delete all.weeks[currentWeekKey];
    await saveAll(all);
    render();
  };
  const targetInput = document.getElementById("targetInput");
  // 小数点后仅允许输入 1 位：多余位数直接截掉，不四舍五入
  targetInput.addEventListener("input", () => {
    const v = targetInput.value;
    if (!v) return;
    const m = /^(\d*)(?:\.(\d?))?/.exec(v);
    const limited = m ? (m[2] !== undefined ? `${m[1]}.${m[2]}` : m[1]) : "";
    if (limited && limited !== v) targetInput.value = limited;
  });
  // 上下键循环选择：到 24 再往上回 0，到 0 再往下回 24
  targetInput.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    let v = limit1(Number(targetInput.value) || 0);
    v = e.key === "ArrowUp"
      ? (v >= 24 ? 0 : Math.min(24, limit1(v + 0.1)))
      : (v <= 0 ? 24 : Math.max(0, limit1(v - 0.1)));
    targetInput.value = v;
    targetInput.dispatchEvent(new Event("change"));
  });
  targetInput.onchange = async () => {
    const all = await loadAll();
    let t = Number(targetInput.value);
    if (isNaN(t) || t < 0) t = 0;
    if (t > 24) t = 24;
    t = limit1(t);
    targetInput.value = t;
    all.target = t;
    await saveAll(all);
    render();
  };
  // ---- 备份/恢复：移除扩展会清掉其全部 storage（含 sync），重装前备份、装回后恢复即可找回历史数据 ----
  // 备份为 CSV 文件：首列区分记录类型（备份头/设置/数据行），可用 Excel 打开查看
  const BACKUP_VERSION = 1;
  document.getElementById("exportBackup").onclick = async () => {
    const all = await loadAll();
    const def = getDefaults(all);
    const lines = [
      ["OXT-TIMES备份", `版本${BACKUP_VERSION}`],
      ["设置", "默认上班", def.start],
      ["设置", "默认下班", def.end],
      ["设置", "目标日均", limit1(Number(all.target ?? DEFAULT_TARGET) || 0)],
      ["数据", "周一", "日期", "星期", "上班", "下班", "状态", "已改上班", "已改下班"]
    ];
    for (const [mon, arr] of Object.entries(all.weeks)) {
      for (const row of arr) {
        const t = row.touched ?? { start: true, end: true };
        lines.push([
          "数据", mon, row.date, row.week ?? "",
          row.start ?? "", row.end ?? "", row.status ?? "normal",
          t.start ? 1 : 0, t.end ? 1 : 0
        ]);
      }
    }
    const csv = lines.map(r => r.join(",")).join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ox-times-backup-${dateKey(new Date())}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const importFileEl = document.getElementById("importFile");
  document.getElementById("importBackup").onclick = () => importFileEl.click();
  importFileEl.onchange = async () => {
    const file = importFileEl.files[0];
    importFileEl.value = ""; // 允许重复选择同一文件
    if (!file) return;
    // 解析 CSV：首列「备份头/设置/数据」区分记录类型；首行必须是备份头，避免把其它 CSV 误当备份
    const text = await file.text();
    const rows = text.replace(/^\uFEFF/, "").split(/\r?\n/).map(l => l.split(","));
    const meta = { defaults: {}, target: DEFAULT_TARGET };
    const weeks = {};
    let valid = false;
    for (const r of rows) {
      if (!r[0]) continue;
      if (r[0] === "OXT-TIMES备份" && r[1]?.startsWith("版本")) { valid = true; continue; }
      if (!valid) continue;
      if (r[0] === "设置") {
        if (r[1] === "默认上班") meta.defaults.start = r[2];
        else if (r[1] === "默认下班") meta.defaults.end = r[2];
        else if (r[1] === "目标日均") meta.target = Number(r[2]);
      } else if (r[0] === "数据" && /^\d{4}-\d{2}-\d{2}$/.test(r[1] ?? "")) {
        const [_, mon, date, week, start, end, status, ts, te] = r;
        (weeks[mon] ??= []).push({
          date, week, status: status || "normal",
          start, end,
          touched: { start: ts === "1", end: te === "1" }
        });
      }
    }
    if (!valid) {
      alert("备份文件不匹配：不是本扩展导出的 CSV 备份。");
      return;
    }
    if (!confirm(`恢复将覆盖当前全部数据（${Object.keys(weeks).length} 周记录及设置），确认继续？`)) return;
    // clear + set：完整替换为备份内容，现库中多余的周键一并清掉
    await chrome.storage.sync.clear();
    await chrome.storage.sync.set({
      [META_KEY]: meta,
      ...Object.fromEntries(Object.entries(weeks).map(([mon, arr]) => [weekStorageKey(mon), arr]))
    });
    currentWeekKey = weekKey(new Date());
    render();
  };
}

document.getElementById("footerYear").textContent = new Date().getFullYear();
const REPO = "liuensong/OXT-TIMES";
// 版本号取自 manifest，读取失败（如本地直接打开）时留空；点击版本号前往该版本的 Release 页面
let currentVersion = "";
try {
  currentVersion = chrome.runtime.getManifest().version || "";
  const versionEl = document.getElementById("footerVersion");
  if (currentVersion) {
    const a = document.createElement("a");
    a.className = "footer-link";
    a.href = `https://github.com/${REPO}/releases/tag/${encodeURIComponent(currentVersion)}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = `当前版本 ${currentVersion}，点击查看该版本`;
    a.textContent = ` · v${currentVersion}`;
    versionEl.replaceChildren(a);
  }
} catch (e) {
  document.getElementById("footerVersion").textContent = "";
}

// ---- 版本更新检查：异步读取 GitHub tags，有新版本时在版本号后追加可点击的升级入口 ----
const UPDATE_CACHE_KEY = `${STORAGE_PREFIX}:update`;
// 6 小时内复用上次结果，避免频繁打开弹窗耗尽 GitHub API 匿名配额（60 次/小时）
const UPDATE_TTL = 6 * 60 * 60 * 1000;

// 解析 1.2.3 / v1.2.3，返回 [major, minor, patch]；非语义化版本返回 null
function parseSemver(v) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(v ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function isNewer(latest, current) {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}
// tags 接口不保证按版本号排序，取其中语义化版本最大的一个
async function fetchLatestTag() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/tags?per_page=100`, {
    headers: { Accept: "application/vnd.github+json" }
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const tags = await res.json();
  let latest = null;
  for (const t of tags) {
    if (parseSemver(t.name) && (!latest || isNewer(t.name, latest))) latest = t.name;
  }
  return latest;
}
async function checkUpdate(current) {
  const el = document.getElementById("footerUpdate");
  if (!el || !current) return;
  try {
    const cache = (await chrome.storage.local.get(UPDATE_CACHE_KEY))[UPDATE_CACHE_KEY];
    let latest = cache?.latest;
    if (!cache || Date.now() - cache.at > UPDATE_TTL) {
      latest = await fetchLatestTag();
      await chrome.storage.local.set({ [UPDATE_CACHE_KEY]: { at: Date.now(), latest } });
    }
    if (!latest || !isNewer(latest, current)) return;
    const a = document.createElement("a");
    a.className = "footer-link footer-update";
    // 新版本下载地址：该版本 tag 的 GitHub Release 页面
    a.href = `https://github.com/${REPO}/releases/tag/${encodeURIComponent(latest)}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = `发现新版本 ${latest}，点击前往下载更新`;
    a.textContent = ` · 有新版本 ${latest} ↗`;
    el.replaceChildren(a);
  } catch (e) {
    // 网络异常或 API 限流时静默忽略，不影响正常使用
  }
}

checkUpdate(currentVersion);
render();
