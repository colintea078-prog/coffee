(() => {
  const DEFAULT_ICON_HTML = `<img src="/coffee-icon.png" alt="手冲日记" />`;
  const RATING_TEXTS = ["未评分", "清淡顺口", "均衡柔和", "香气在线", "余韵回甘", "今日神杯"];
  const CN_MONTHS = ["", "一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"];
  const EN_MONTHS = ["", "Jan.", "Feb.", "Mar.", "Apr.", "May", "Jun.", "Jul.", "Aug.", "Sep.", "Oct.", "Nov.", "Dec."];

  const urlParams = new URLSearchParams(window.location.search);
  const urlUser = urlParams.get("u");
  const urlKey = urlParams.get("k");
  if (urlKey) {
    localStorage.setItem("pour_access_key", urlKey);
  }
  let accessKey = urlKey || localStorage.getItem("pour_access_key") || "";

  const now = new Date();
  const state = {
    activeUser: urlUser === "b" ? "b" : (urlUser === "a" ? "a" : (localStorage.getItem("pour_active_user") || "a")),
    viewYear: now.getFullYear(),
    viewMonth: now.getMonth() + 1,
    selectedDate: formatDate(now),
    profiles: [],
    profileMap: {},
    settings: {},
    checkins: [],
    latest: {},
    activeBrewing: {},
    brewFormMode: "create", // "create" | "finish"
    finishingCheckinId: null,
    brewFormUser: "a",
    brewFlavor: "",
    brewRating: 0,
  };

  const $ = (id) => document.getElementById(id);

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function formatDate(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function formatDateTimeLocal(d) {
    return `${formatDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function currentMonthStr() {
    return `${state.viewYear}-${pad(state.viewMonth)}`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 2200);
  }

  function daysSinceDate(dateStr) {
    if (!dateStr) return null;
    const parts = String(dateStr).slice(0, 10).split("-").map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return null;
    const nowD = new Date();
    const todayStart = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate());
    const targetStart = new Date(parts[0], parts[1] - 1, parts[2]);
    const diff = Math.round((todayStart - targetStart) / 86400000);
    return Math.max(0, diff);
  }

  function formatBreakCoffeeText(lastRec) {
    if (!lastRec || !lastRec.date_str) return "还没记录过";
    const days = daysSinceDate(lastRec.date_str);
    if (days === null) return "还没记录过";
    if (days === 0) return `今天刚喝 · 断咖 0 天`;
    return `已断咖 ${days} 天`;
  }

  async function api(path, options = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
    if (accessKey) {
      headers["X-Access-Key"] = accessKey;
    }
    const res = await fetch(path, Object.assign({}, options, { headers }));
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      const entered = prompt("这本手冲日记上了锁，请输入访问暗号：");
      if (entered && entered.trim()) {
        accessKey = entered.trim();
        localStorage.setItem("pour_access_key", accessKey);
        return api(path, options);
      }
      throw new Error("需要正确暗号才能打开手冲日记");
    }
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function compressImage(file, size = 160) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("图片格式不支持"));
        img.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext("2d");
          const minSide = Math.min(img.width, img.height);
          const sx = (img.width - minSide) / 2;
          const sy = (img.height - minSide) / 2;
          ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
          resolve(canvas.toDataURL("image/jpeg", 0.82));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function avatarInner(profile) {
    if (profile.avatar) {
      return `<img src="${profile.avatar}" alt="${escapeHtml(profile.name)}" />`;
    }
    return escapeHtml((profile.name || "?").slice(0, 1));
  }

  async function loadState(silent = false) {
    const refreshBtn = $("refreshBtn");
    if (!silent) refreshBtn.classList.add("spinning");
    try {
      const data = await api(`/api/state?month=${encodeURIComponent(currentMonthStr())}`);
      state.profiles = data.profiles || [];
      state.profileMap = {};
      state.profiles.forEach((p) => { state.profileMap[p.id] = p; });
      state.settings = data.settings || {};
      state.checkins = data.checkins || [];
      state.latest = data.latest || {};
      state.activeBrewing = data.active_brewing || {};
      renderAll();
      $("syncStatus").textContent = `已同步 · ${new Date().toTimeString().slice(0, 5)} · 云端双人互通`;
    } catch (err) {
      if (!silent) showToast(err.message);
    } finally {
      if (!silent) setTimeout(() => refreshBtn.classList.remove("spinning"), 300);
    }
  }

  function renderAll() {
    renderBrand();
    renderDuoStrip();
    renderQuickBrewBar();
    renderCalendar();
    renderDayLogs();
  }

  function renderBrand() {
    const title = state.settings.app_title || "手冲日记";
    const sub = state.settings.app_subtitle || "每日风味萃取手账";
    const icon = state.settings.app_icon || "";
    $("appTitle").textContent = title;
    $("appSubtitle").textContent = sub;
    document.title = `${title} · Pour Over`;
    $("brandIcon").innerHTML = icon ? `<img src="${icon}" alt="logo" />` : DEFAULT_ICON_HTML;
  }

  function renderDuoStrip() {
    const counts = { a: 0, b: 0 };
    state.checkins.forEach((c) => {
      if (counts[c.user_id] !== undefined) counts[c.user_id] += 1;
    });

    $("duoStrip").innerHTML = state.profiles.map((p, idx) => {
      const isActive = p.id === state.activeUser;
      const lastRec = state.latest[p.id];
      const brewing = state.activeBrewing[p.id];
      const lastTxt = brewing
        ? `<span class="brewing-pill"><span class="brewing-dot"></span>正在喝 · ${escapeHtml(brewing.time_str)}</span>`
        : escapeHtml(formatBreakCoffeeText(lastRec));
      const sideCls = idx === 0 ? "left" : "right";
      const tapeVar = idx === 0 ? "var(--tape-a)" : "var(--tape-b)";
      return `
        <button class="sticky-note ${sideCls} ${isActive ? "active" : ""}" data-uid="${p.id}" style="--member-color: ${p.color}">
          <span class="washi-tape" style="--tape-color: ${tapeVar}"></span>
          <div class="note-top">
            <div class="avatar">${avatarInner(p)}</div>
            <div class="note-info">
              <div class="note-name-row">
                <span class="note-name">${escapeHtml(p.name)}</span>
                ${isActive ? `<span class="me-stamp">我</span>` : ""}
              </div>
              <div class="note-break">${lastTxt}</div>
            </div>
          </div>
          <div class="note-bottom">
            <span class="note-cups">${counts[p.id] || 0}<small>杯 / 本月</small></span>
            <span class="note-tag">${escapeHtml(p.badge || "")}</span>
          </div>
        </button>
      `;
    }).join("");

    $("duoStrip").querySelectorAll(".sticky-note").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeUser = btn.dataset.uid;
        localStorage.setItem("pour_active_user", state.activeUser);
        renderDuoStrip();
        renderQuickBrewBar();
        const p = state.profileMap[state.activeUser];
        showToast(`已切换为「${p ? p.name : ""}」视角`);
      });
    });
  }

  function calcElapsedMin(happenedAt) {
    if (!happenedAt) return 0;
    const dt = new Date(String(happenedAt).replace(" ", "T"));
    if (isNaN(dt.getTime())) return 0;
    return Math.max(0, Math.round((Date.now() - dt.getTime()) / 60000));
  }

  function renderQuickBrewBar() {
    const me = state.profileMap[state.activeUser];
    const name = me ? me.name : "我";
    const brewing = state.activeBrewing[state.activeUser];
    const btn = $("quickBrewBtn");
    if (brewing) {
      const mins = calcElapsedMin(brewing.happened_at);
      btn.classList.add("is-finishing");
      $("quickBrewLabel").textContent = "喝完了";
      $("quickBrewSub").textContent = `${brewing.time_str} 开喝 · 已进行 ${mins} 分钟 · 点此结束`;
      $("quickBrewBadge").textContent = "完";
    } else {
      btn.classList.remove("is-finishing");
      $("quickBrewLabel").textContent = "开始喝咖啡";
      $("quickBrewSub").textContent = `当前视角：${name} · 点一下记下开喝`;
      $("quickBrewBadge").textContent = "开";
    }
  }

  function renderCalendar() {
    $("calMonthTitle").textContent = CN_MONTHS[state.viewMonth] || `${state.viewMonth}月`;
    $("calYearEng").textContent = `${EN_MONTHS[state.viewMonth] || ""} ${state.viewYear}`;

    const byDate = {};
    state.checkins.forEach((c) => {
      if (!byDate[c.date_str]) byDate[c.date_str] = { a: 0, b: 0 };
      if (byDate[c.date_str][c.user_id] !== undefined) {
        byDate[c.date_str][c.user_id] += 1;
      }
    });

    let syncDays = 0;
    Object.values(byDate).forEach((v) => {
      if (v.a > 0 && v.b > 0) syncDays += 1;
    });
    $("syncDaysPill").textContent = `同频 ${syncDays} 天`;

    const firstDay = new Date(state.viewYear, state.viewMonth - 1, 1);
    const daysInMonth = new Date(state.viewYear, state.viewMonth, 0).getDate();
    const startOffset = (firstDay.getDay() + 6) % 7;
    const todayStr = formatDate(new Date());

    const cells = [];
    for (let i = 0; i < startOffset; i++) {
      cells.push(`<div class="day-box empty"></div>`);
    }

    const pA = state.profileMap["a"] || { name: "A", color: "#C4733B", avatar: "" };
    const pB = state.profileMap["b"] || { name: "B", color: "#5B7F67", avatar: "" };

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${state.viewYear}-${pad(state.viewMonth)}-${pad(day)}`;
      const stat = byDate[dateStr] || { a: 0, b: 0 };
      const both = stat.a > 0 && stat.b > 0;
      const classes = ["day-box"];
      if (dateStr === todayStr) classes.push("is-today");
      if (both) classes.push("is-both");
      if (dateStr === state.selectedDate) classes.push("is-selected");

      let markers = "";
      if (stat.a > 0) {
        markers += `
          <span class="cal-dot" style="--dot-color:${pA.color}" title="${escapeHtml(pA.name)} ${stat.a}次">
            ${avatarInner(pA)}
            ${stat.a > 1 ? `<span class="cal-dot-count">${stat.a}</span>` : ""}
          </span>
        `;
      }
      if (stat.b > 0) {
        markers += `
          <span class="cal-dot" style="--dot-color:${pB.color}" title="${escapeHtml(pB.name)} ${stat.b}次">
            ${avatarInner(pB)}
            ${stat.b > 1 ? `<span class="cal-dot-count">${stat.b}</span>` : ""}
          </span>
        `;
      }

      cells.push(`
        <button class="${classes.join(" ")}" data-date="${dateStr}">
          <span class="num-txt">${day}</span>
          <span class="cal-markers">${markers}</span>
        </button>
      `);
    }

    $("calGrid").innerHTML = cells.join("");
    $("calGrid").querySelectorAll(".day-box[data-date]").forEach((cell) => {
      cell.addEventListener("click", () => {
        state.selectedDate = cell.dataset.date;
        renderCalendar();
        renderDayLogs();
      });
    });

    $("calLegend").innerHTML = `
      <span class="legend-item"><span class="legend-swatch" style="background:${pA.color}"></span>${escapeHtml(pA.name)}</span>
      <span class="legend-item"><span class="legend-swatch" style="background:${pB.color}"></span>${escapeHtml(pB.name)}</span>
      <span class="legend-item"><span class="legend-hl"></span>同频日</span>
    `;
  }

  function renderDayLogs() {
    const todayStr = formatDate(new Date());
    const dateLabel = state.selectedDate === todayStr ? `今天 (${state.selectedDate.slice(5)})` : state.selectedDate;
    $("selectedDateTitle").textContent = `${dateLabel} · 饮用记录`;

    const items = state.checkins.filter((c) => c.date_str === state.selectedDate);
    if (items.length === 0) {
      $("selectedDateSub").textContent = "还没有记录";
      $("dayLogList").innerHTML = `<div class="empty-log">这一天风平浪静，还没人喝咖啡 ☕</div>`;
      return;
    }

    $("selectedDateSub").textContent = `共 ${items.length} 条萃取记录`;
    $("dayLogList").innerHTML = items.map((c) => {
      const p = state.profileMap[c.user_id] || { name: c.user_id, color: "#B86B3B", avatar: "" };
      const beans = c.rating > 0 ? "☕".repeat(c.rating) : "";
      let timeLabel = escapeHtml(c.time_str);
      if (c.status === "brewing") {
        timeLabel = `${escapeHtml(c.time_str)} <span class="brewing-pill"><span class="brewing-dot"></span>正在喝</span>`;
      } else if (c.end_time_str) {
        const durTxt = c.duration_min ? ` · ${c.duration_min}分钟` : "";
        timeLabel = `${escapeHtml(c.time_str)} ~ ${escapeHtml(c.end_time_str)}${durTxt}`;
      }
      return `
        <div class="log-item" style="--member-color: ${p.color}">
          <div class="log-avatar">${avatarInner(p)}</div>
          <div class="log-body">
            <div class="log-top">
              <div class="log-who">
                <span class="log-name">${escapeHtml(p.name)}</span>
                <span class="log-time">${timeLabel}</span>
              </div>
              <button class="log-del-btn" data-del-id="${c.id}" title="删除这条记录">删除</button>
            </div>
            ${(c.flavor || beans) ? `
              <div class="log-tags">
                ${c.flavor ? `<span class="flavor-tag">${escapeHtml(c.flavor)}</span>` : ""}
                ${beans ? `<span class="rating-beans">${beans}</span>` : ""}
              </div>
            ` : ""}
            ${c.note ? `<p class="log-note">${escapeHtml(c.note)}</p>` : ""}
          </div>
        </div>
      `;
    }).join("");

    $("dayLogList").querySelectorAll(".log-del-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("确定要删掉这一杯的记录吗？")) return;
        try {
          await api(`/api/checkins/${btn.dataset.delId}`, { method: "DELETE" });
          showToast("已删除记录");
          await loadState(true);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  async function handleQuickBrew() {
    const brewing = state.activeBrewing[state.activeUser];
    if (brewing) {
      // 正在喝 -> 点「喝完了」弹出可选风味抽屉，可直接不填完成
      openFinishModal(brewing);
      return;
    }

    // 空闲 -> 点「开始喝咖啡」新建一条正在喝记录（只算 1 杯）
    const btn = $("quickBrewBtn");
    btn.disabled = true;
    try {
      await api("/api/checkins", {
        method: "POST",
        body: JSON.stringify({ user_id: state.activeUser, status: "brewing" }),
      });
      const nowD = new Date();
      state.viewYear = nowD.getFullYear();
      state.viewMonth = nowD.getMonth() + 1;
      state.selectedDate = formatDate(nowD);
      await loadState(true);
      const p = state.profileMap[state.activeUser];
      showToast(`${p ? p.name : ""} 开始喝咖啡了，已通知对方 ☕`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  function openFinishModal(brewingRec) {
    state.brewFormMode = "finish";
    state.finishingCheckinId = brewingRec.id;
    state.brewFormUser = brewingRec.user_id;
    state.brewFlavor = brewingRec.flavor || "";
    state.brewRating = brewingRec.rating || 0;

    const mins = Math.max(1, calcElapsedMin(brewingRec.happened_at));
    const nowTime = `${pad(new Date().getHours())}:${pad(new Date().getMinutes())}`;
    $("brewModalTitle").textContent = "喝完了！顺手记个风味（可不填）";
    $("finishSummary").style.display = "block";
    $("finishSummary").innerHTML = `本杯时间：<b>${escapeHtml(brewingRec.time_str)} ~ ${nowTime}</b>（约 ${mins} 分钟）<br/>下面风味、评分、备注都可以留空，直接点按钮就能完成。`;
    $("brewUserField").style.display = "none";
    $("brewTimeField").style.display = "none";
    $("brewTimeInput").required = false;
    $("brewSubmitBtn").textContent = "确认喝完（可不填）";

    $("brewNoteInput").value = brewingRec.note || "";
    $("flavorChips").querySelectorAll(".chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.flavor === state.brewFlavor);
    });
    updateBeanRatingUI();
    $("brewModal").classList.add("open");
  }

  function openBrewModal(forDateStr = null) {
    state.brewFormMode = "create";
    state.finishingCheckinId = null;
    state.brewFormUser = state.activeUser;
    state.brewFlavor = "";
    state.brewRating = 0;

    $("brewModalTitle").textContent = "补记一杯风味记录";
    $("finishSummary").style.display = "none";
    $("brewUserField").style.display = "flex";
    $("brewTimeField").style.display = "flex";
    $("brewTimeInput").required = true;
    $("brewSubmitBtn").textContent = "保存这一杯";

    $("brewUserSegment").innerHTML = state.profiles.map((p) => `
      <button type="button" class="seg-btn ${p.id === state.brewFormUser ? "active" : ""}" data-uid="${p.id}" style="--member-color:${p.color}">
        ${escapeHtml(p.name)}
      </button>
    `).join("");
    $("brewUserSegment").querySelectorAll(".seg-btn").forEach((b) => {
      b.addEventListener("click", () => {
        state.brewFormUser = b.dataset.uid;
        $("brewUserSegment").querySelectorAll(".seg-btn").forEach((x) => x.classList.toggle("active", x === b));
      });
    });

    const nowD = new Date();
    if (forDateStr && forDateStr !== formatDate(nowD)) {
      $("brewTimeInput").value = `${forDateStr}T${pad(nowD.getHours())}:${pad(nowD.getMinutes())}`;
    } else {
      $("brewTimeInput").value = formatDateTimeLocal(nowD);
    }

    $("brewNoteInput").value = "";
    $("flavorChips").querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
    updateBeanRatingUI();
    $("brewModal").classList.add("open");
  }

  function updateBeanRatingUI() {
    $("beanRating").querySelectorAll(".bean-btn").forEach((b) => {
      b.classList.toggle("lit", Number(b.dataset.val) <= state.brewRating);
    });
    $("ratingHint").textContent = RATING_TEXTS[state.brewRating] || "未评分";
  }

  function openSettingsModal() {
    $("settingTitleInput").value = state.settings.app_title || "手冲日记";
    $("settingSubtitleInput").value = state.settings.app_subtitle || "每日风味萃取手账";
    $("settingsIconPreview").innerHTML = state.settings.app_icon
      ? `<img src="${state.settings.app_icon}" alt="icon" />`
      : DEFAULT_ICON_HTML;

    const pA = state.profileMap["a"];
    const pB = state.profileMap["b"];
    document.querySelectorAll(".nameA").forEach((el) => (el.textContent = pA ? pA.name : "A"));
    document.querySelectorAll(".nameB").forEach((el) => (el.textContent = pB ? pB.name : "B"));

    $("profileEditors").innerHTML = state.profiles.map((p) => `
      <div class="profile-edit-card" data-pid="${p.id}">
        <div class="profile-edit-top">
          <div class="avatar" id="previewAvatar_${p.id}" style="--member-color:${p.color}">${avatarInner(p)}</div>
          <label class="upload-pill">
            换头像
            <input type="file" accept="image/*" hidden data-avatar-upload="${p.id}" />
          </label>
          ${p.avatar ? `<button type="button" class="ghost-pill" data-avatar-clear="${p.id}">清除头像</button>` : ""}
        </div>
        <div class="two-col">
          <div class="field">
            <label>昵称</label>
            <input type="text" value="${escapeHtml(p.name)}" maxlength="16" data-pname="${p.id}" />
          </div>
          <div class="field">
            <label>流派标签</label>
            <input type="text" value="${escapeHtml(p.badge || "")}" maxlength="12" data-pbadge="${p.id}" placeholder="比如 浅烘派" />
          </div>
        </div>
        <div class="field">
          <label>对方打卡时提醒我（Bark 链接 或 微信 PushPlus Token）</label>
          <div class="push-row">
            <input type="text" value="${escapeHtml(p.push_url || "")}" maxlength="260" data-ppush="${p.id}" placeholder="https://api.day.app/xxx 或 PushPlus Token" />
            <button type="button" class="ghost-pill" data-ptest="${p.id}">测一下</button>
          </div>
        </div>
        <div class="color-row">
          <label style="font-size:12px;color:var(--ink-muted)">专属代表色</label>
          <input type="color" value="${p.color}" data-pcolor="${p.id}" />
          <button type="button" class="secondary-btn" style="margin-left:auto" data-psave="${p.id}">保存 ${escapeHtml(p.name)}</button>
        </div>
      </div>
    `).join("");

    state.profiles.forEach((p) => {
      const card = $("profileEditors").querySelector(`[data-pid="${p.id}"]`);
      let draftAvatar = p.avatar || "";

      const fileInput = card.querySelector(`[data-avatar-upload="${p.id}"]`);
      fileInput.addEventListener("change", async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
          draftAvatar = await compressImage(file, 160);
          $(`previewAvatar_${p.id}`).innerHTML = `<img src="${draftAvatar}" alt="preview" />`;
          showToast("头像已裁剪，点保存生效");
        } catch (err) {
          showToast(err.message);
        }
      });

      const clearBtn = card.querySelector(`[data-avatar-clear="${p.id}"]`);
      if (clearBtn) {
        clearBtn.addEventListener("click", () => {
          draftAvatar = "";
          const nameVal = card.querySelector(`[data-pname="${p.id}"]`).value.trim() || p.name;
          $(`previewAvatar_${p.id}`).textContent = nameVal.slice(0, 1);
          showToast("已清除，点保存生效");
        });
      }

      card.querySelector(`[data-ptest="${p.id}"]`).addEventListener("click", async () => {
        const push_url = card.querySelector(`[data-ppush="${p.id}"]`).value.trim();
        if (!push_url) return showToast("先填入 Bark 链接或 PushPlus Token");
        try {
          showToast("正在发送测试提醒…");
          await api("/api/test-push", {
            method: "POST",
            body: JSON.stringify({ id: p.id, push_url }),
          });
          showToast("测试通知已发出，看看手机弹窗 ☕");
        } catch (err) {
          showToast(err.message);
        }
      });

      card.querySelector(`[data-psave="${p.id}"]`).addEventListener("click", async () => {
        const name = card.querySelector(`[data-pname="${p.id}"]`).value.trim();
        const badge = card.querySelector(`[data-pbadge="${p.id}"]`).value.trim();
        const color = card.querySelector(`[data-pcolor="${p.id}"]`).value;
        const push_url = card.querySelector(`[data-ppush="${p.id}"]`).value.trim();
        if (!name) return showToast("昵称不能为空");
        try {
          await api("/api/profile", {
            method: "POST",
            body: JSON.stringify({ id: p.id, name, badge, color, avatar: draftAvatar, push_url }),
          });
          showToast(`「${name}」资料已保存并同步`);
          await loadState(true);
          openSettingsModal();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    $("settingsModal").classList.add("open");
  }

  function copyShareLink(uid) {
    const url = new URL(window.location.href);
    url.searchParams.set("u", uid);
    if (accessKey) url.searchParams.set("k", accessKey);
    const link = url.toString();
    navigator.clipboard.writeText(link).then(
      () => showToast("专属链接已复制，直接发给她就行"),
      () => prompt("复制下面的专属链接：", link)
    );
  }

  function bindEvents() {
    $("quickBrewBtn").addEventListener("click", handleQuickBrew);
    $("detailBrewBtn").addEventListener("click", () => openBrewModal(null));
    $("addForDateBtn").addEventListener("click", () => openBrewModal(state.selectedDate));
    $("refreshBtn").addEventListener("click", () => loadState(false));
    $("settingsBtn").addEventListener("click", openSettingsModal);

    $("prevMonthBtn").addEventListener("click", () => {
      state.viewMonth -= 1;
      if (state.viewMonth < 1) {
        state.viewMonth = 12;
        state.viewYear -= 1;
      }
      state.selectedDate = `${state.viewYear}-${pad(state.viewMonth)}-01`;
      loadState(true);
    });

    $("nextMonthBtn").addEventListener("click", () => {
      state.viewMonth += 1;
      if (state.viewMonth > 12) {
        state.viewMonth = 1;
        state.viewYear += 1;
      }
      state.selectedDate = `${state.viewYear}-${pad(state.viewMonth)}-01`;
      loadState(true);
    });

    $("todayBtn").addEventListener("click", () => {
      const t = new Date();
      state.viewYear = t.getFullYear();
      state.viewMonth = t.getMonth() + 1;
      state.selectedDate = formatDate(t);
      loadState(true);
    });

    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => $(btn.dataset.close).classList.remove("open"));
    });
    document.querySelectorAll(".modal-backdrop").forEach((bd) => {
      bd.addEventListener("click", (e) => {
        if (e.target === bd) bd.classList.remove("open");
      });
    });

    $("flavorChips").querySelectorAll(".chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const val = chip.dataset.flavor;
        state.brewFlavor = state.brewFlavor === val ? "" : val;
        $("flavorChips").querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c.dataset.flavor === state.brewFlavor));
      });
    });

    $("beanRating").querySelectorAll(".bean-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const v = Number(btn.dataset.val);
        state.brewRating = state.brewRating === v ? 0 : v;
        updateBeanRatingUI();
      });
    });

    $("brewForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const note = $("brewNoteInput").value.trim();
      try {
        if (state.brewFormMode === "finish" && state.finishingCheckinId) {
          await api("/api/checkins/finish", {
            method: "POST",
            body: JSON.stringify({
              id: state.finishingCheckinId,
              flavor: state.brewFlavor,
              rating: state.brewRating,
              note,
            }),
          });
          $("brewModal").classList.remove("open");
          await loadState(true);
          showToast("喝完了，已同步并通知对方 ☕");
          return;
        }

        const happenedAt = $("brewTimeInput").value;
        await api("/api/checkins", {
          method: "POST",
          body: JSON.stringify({
            user_id: state.brewFormUser,
            status: "done",
            happened_at: happenedAt,
            flavor: state.brewFlavor,
            rating: state.brewRating,
            note,
          }),
        });
        $("brewModal").classList.remove("open");
        const dPart = happenedAt.slice(0, 10);
        state.viewYear = Number(dPart.slice(0, 4));
        state.viewMonth = Number(dPart.slice(5, 7));
        state.selectedDate = dPart;
        await loadState(true);
        showToast("这一杯已记入双人手账 ☕");
      } catch (err) {
        showToast(err.message);
      }
    });

    $("appIconInput").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const dataUrl = await compressImage(file, 160);
        await api("/api/settings", {
          method: "POST",
          body: JSON.stringify({ app_icon: dataUrl }),
        });
        $("settingsIconPreview").innerHTML = `<img src="${dataUrl}" alt="icon" />`;
        await loadState(true);
        showToast("咖啡图标已更新");
      } catch (err) {
        showToast(err.message);
      }
    });

    $("resetAppIconBtn").addEventListener("click", async () => {
      try {
        await api("/api/settings", { method: "POST", body: JSON.stringify({ app_icon: "" }) });
        $("settingsIconPreview").innerHTML = DEFAULT_ICON_HTML;
        await loadState(true);
        showToast("已恢复默认手冲壶图标");
      } catch (err) {
        showToast(err.message);
      }
    });

    $("saveSiteSettingsBtn").addEventListener("click", async () => {
      const app_title = $("settingTitleInput").value.trim() || "手冲日记";
      const app_subtitle = $("settingSubtitleInput").value.trim();
      try {
        await api("/api/settings", {
          method: "POST",
          body: JSON.stringify({ app_title, app_subtitle }),
        });
        await loadState(true);
        showToast("标题已更新");
      } catch (err) {
        showToast(err.message);
      }
    });

    $("copyLinkA").addEventListener("click", () => copyShareLink("a"));
    $("copyLinkB").addEventListener("click", () => copyShareLink("b"));

    $("clearAllBtn").addEventListener("click", async () => {
      if (!confirm("确定清空所有打卡记录吗？清空后无法恢复。")) return;
      try {
        await api("/api/clear-all", { method: "POST", body: "{}" });
        $("settingsModal").classList.remove("open");
        await loadState(true);
        showToast("记录已全部清空");
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  bindEvents();
  loadState(false);

  setInterval(() => {
    if (!document.hidden) {
      loadState(true);
    }
  }, 15000);
})();
