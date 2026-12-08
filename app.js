// ==========================================
// 1. CONFIGURACIÓN DE INDEXEDDB
// ==========================================
const DB_NAME = 'ActividadesPWADB';
const DB_VERSION = 1;
let db = null;

function initDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const database = event.target.result;
      if (!database.objectStoreNames.contains('activities')) {
        const store = database.createObjectStore('activities', { keyPath: 'id' });
        store.createIndex('dueDate', 'dueDate', { unique: false });
      }
      if (!database.objectStoreNames.contains('syncQueue')) {
        database.createObjectStore('syncQueue', { keyPath: 'queueId', autoIncrement: true });
      }
    };

    request.onsuccess = (event) => {
      db = event.target.result;
      resolve(db);
    };

    request.onerror = (event) => reject(event.target.error);
  });
}

function dbOperation(storeName, mode, callback) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const request = callback(store);
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
  });
}

// ==========================================
// 2. OPERACIONES CRUD EN INDEXEDDB
// ==========================================
async function getAllActivities() {
  return new Promise((resolve) => {
    const tx = db.transaction('activities', 'readonly');
    const store = tx.objectStore('activities');
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result || []);
  });
}

async function saveActivity(activity, isUpdate = false) {
  const record = {
    ...activity,
    synced: navigator.onLine,
    updatedAt: new Date().toISOString()
  };

  await dbOperation('activities', 'readwrite', (store) => store.put(record));

  if (navigator.onLine) {
    await sendToServer([{ action: isUpdate ? 'UPDATE' : 'CREATE', payload: record }]);
  } else {
    await enqueueSync(isUpdate ? 'UPDATE' : 'CREATE', record);
  }
}

async function deleteActivity(id) {
  await dbOperation('activities', 'readwrite', (store) => store.delete(id));

  if (navigator.onLine) {
    await sendToServer([{ action: 'DELETE', payload: { id } }]);
  } else {
    await enqueueSync('DELETE', { id });
  }
}

// ==========================================
// 3. COLA DE SINCRONIZACIÓN OFFLINE
// ==========================================
async function enqueueSync(action, payload) {
  await dbOperation('syncQueue', 'readwrite', (store) =>
    store.add({ action, payload, timestamp: Date.now() })
  );
  updateSyncBanner();

  // Registrar Background Sync API si el navegador lo soporta
  if ('serviceWorker' in navigator && 'SyncManager' in window) {
    const reg = await navigator.serviceWorker.ready;
    try {
      await reg.sync.register('sync-activities');
    } catch (err) {
      console.warn('Background Sync no disponible, se usará fallback online:', err);
    }
  }
}

async function getSyncQueue() {
  return new Promise((resolve) => {
    const tx = db.transaction('syncQueue', 'readonly');
    const req = tx.objectStore('syncQueue').getAll();
    req.onsuccess = () => resolve(req.result || []);
  });
}

async function syncPendingChanges() {
  if (!navigator.onLine) return;
  const queue = await getSyncQueue();
  if (queue.length === 0) {
    updateSyncBanner();
    return;
  }

  const success = await sendToServer(queue);
  if (success) {
    // Limpiar cola y marcar registros locales como sincronizados
    await dbOperation('syncQueue', 'readwrite', (store) => store.clear());
    const all = await getAllActivities();
    const tx = db.transaction('activities', 'readwrite');
    const store = tx.objectStore('activities');
    all.forEach((item) => {
      item.synced = true;
      store.put(item);
    });

    showNotification('Sincronización completada', `Se sincronizaron ${queue.length} cambios con el servidor.`);
    updateSyncBanner();
    renderActivities();
  }
}

async function sendToServer(operations) {
  try {
    const response = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations })
    });
    return response.ok;
  } catch (error) {
    console.warn('Sin conexión al servidor, guardado en cola local.');
    return false;
  }
}

// ==========================================
// 4. NOTIFICATIONS API & RECORDATORIOS
// ==========================================
async function requestNotificationPermission() {
  if (!('Notification' in window)) {
    alert('Este navegador no soporta la API de Notificaciones.');
    return;
  }
  const permission = await Notification.requestPermission();
  updateNotifyButton();
  if (permission === 'granted') {
    showNotification('Alertas activadas', 'Recibirás recordatorios de tus actividades programadas.');
  }
}

async function showNotification(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;

  if ('serviceWorker' in navigator) {
    const reg = await navigator.serviceWorker.ready;
    reg.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      vibrate: [200, 100, 200],
      tag: 'actividad-recordatorio'
    });
  } else {
    new Notification(title, { body, icon: '/icons/icon-192.png' });
  }
}

// Verifica cada 15 segundos si alguna actividad pendiente llegó a su hora
setInterval(async () => {
  if (!db) return;
  const now = new Date();
  const activities = await getAllActivities();

  for (const act of activities) {
    if (!act.completed && !act.notified && new Date(act.dueDate) <= now) {
      await showNotification(`Recordatorio: ${act.title}`, act.description || 'Es hora de realizar esta actividad.');
      act.notified = true;
      await dbOperation('activities', 'readwrite', (store) => store.put(act));
    }
  }
}, 15000);

// ==========================================
// 5. INTERFAZ DE USUARIO Y EVENTOS
// ==========================================
const form = document.getElementById('activity-form');
const listContainer = document.getElementById('activities-list');
const filterSelect = document.getElementById('filter-status');

async function renderActivities() {
  const activities = await getAllActivities();
  const filter = filterSelect.value;

  const filtered = activities
    .filter((a) => {
      if (filter === 'pending') return !a.completed;
      if (filter === 'completed') return a.completed;
      return true;
    })
    .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));

  document.getElementById('total-count').textContent = filtered.length;

  if (filtered.length === 0) {
    listContainer.innerHTML = `
      <div class="rounded-2xl border border-dashed border-slate-800 p-8 text-center text-sm text-slate-400">
        No hay actividades en esta vista. Agrega una nueva arriba para comenzar.
      </div>`;
    return;
  }

  const priorityColors = {
    Alta: 'bg-rose-500/15 text-rose-400 border-rose-500/30',
    Media: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    Baja: 'bg-sky-500/15 text-sky-300 border-sky-500/30'
  };

  listContainer.innerHTML = filtered
    .map((act) => {
      const formattedDate = new Date(act.dueDate).toLocaleString('es-MX', {
        dateStyle: 'medium',
        timeStyle: 'short'
      });
      return `
      <article class="rounded-2xl bg-slate-900 border ${act.completed ? 'border-slate-800/60 opacity-70' : 'border-slate-800'} p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition">
        <div class="flex items-start gap-3">
          <input type="checkbox" aria-label="Marcar como completada" ${act.completed ? 'checked' : ''}
            onchange="toggleComplete('${act.id}')"
            class="mt-1 h-5 w-5 rounded border-slate-600 bg-slate-950 text-blue-600 focus:ring-blue-500 cursor-pointer" />
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="font-semibold text-sm ${act.completed ? 'line-through text-slate-400' : 'text-white'}">${escapeHTML(act.title)}</h3>
              <span class="rounded-full border px-2 py-0.5 text-[11px] font-medium ${priorityColors[act.priority] || priorityColors.Media}">
                ${act.priority}
              </span>
              ${
                act.synced
                  ? '<span class="text-[11px] text-emerald-400" title="Sincronizado en la nube">● Sincronizado</span>'
                  : '<span class="text-[11px] text-amber-400" title="Guardado solo en IndexedDB">● Pendiente Sync</span>'
              }
            </div>
            ${act.description ? `<p class="text-xs text-slate-400 mt-1">${escapeHTML(act.description)}</p>` : ''}
            <p class="text-xs text-slate-500 mt-1.5">⏰ ${formattedDate}</p>
          </div>
        </div>

        <div class="flex items-center gap-2 self-end sm:self-center">
          <button type="button" onclick="editActivity('${act.id}')"
            class="rounded-lg bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition">
            Editar
          </button>
          <button type="button" onclick="removeActivity('${act.id}')"
            class="rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 px-3 py-1.5 text-xs font-medium text-rose-300 transition">
            Eliminar
          </button>
        </div>
      </article>`;
    })
    .join('');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const idInput = document.getElementById('activity-id').value;
  const isUpdate = Boolean(idInput);

  const activity = {
    id: isUpdate ? idInput : crypto.randomUUID(),
    title: document.getElementById('title').value.trim(),
    dueDate: document.getElementById('due-date').value,
    description: document.getElementById('description').value.trim(),
    priority: document.getElementById('priority').value,
    completed: false,
    notified: false
  };

  if (isUpdate) {
    const existing = await dbOperation('activities', 'readonly', (s) => s.get(idInput));
    if (existing) activity.completed = existing.completed;
  }

  await saveActivity(activity, isUpdate);
  resetForm();
  renderActivities();
});

window.toggleComplete = async (id) => {
  const act = await dbOperation('activities', 'readonly', (s) => s.get(id));
  if (!act) return;
  act.completed = !act.completed;
  await saveActivity(act, true);
  renderActivities();
};

window.editActivity = async (id) => {
  const act = await dbOperation('activities', 'readonly', (s) => s.get(id));
  if (!act) return;
  document.getElementById('activity-id').value = act.id;
  document.getElementById('title').value = act.title;
  document.getElementById('due-date').value = act.dueDate;
  document.getElementById('description').value = act.description;
  document.getElementById('priority').value = act.priority;

  document.getElementById('form-heading').textContent = 'Editando Actividad';
  document.getElementById('btn-submit').textContent = 'Actualizar Actividad';
  document.getElementById('btn-cancel-edit').classList.remove('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

window.removeActivity = async (id) => {
  await deleteActivity(id);
  renderActivities();
};

function resetForm() {
  form.reset();
  document.getElementById('activity-id').value = '';
  document.getElementById('form-heading').textContent = 'Nueva Actividad / Recordatorio';
  document.getElementById('btn-submit').textContent = 'Guardar Actividad';
  document.getElementById('btn-cancel-edit').classList.add('hidden');
}

document.getElementById('btn-cancel-edit').addEventListener('click', resetForm);
filterSelect.addEventListener('change', renderActivities);
document.getElementById('btn-notify-perm').addEventListener('click', requestNotificationPermission);
document.getElementById('btn-force-sync').addEventListener('click', syncPendingChanges);
document.getElementById('btn-test-push').addEventListener('click', () => {
  if (Notification.permission !== 'granted') {
    requestNotificationPermission();
  } else {
    showNotification('Prueba de Notificación PWA', 'El Service Worker está activo y enviando alertas correctamente.');
  }
});

// ==========================================
// 6. ESTADO DE RED, SINCRONIZACIÓN E INSTALACIÓN
// ==========================================
function updateNetworkUI() {
  const badge = document.getElementById('network-badge');
  const dot = document.getElementById('network-dot');
  const text = document.getElementById('network-text');

  if (navigator.onLine) {
    badge.className = 'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
    dot.className = 'h-2 w-2 rounded-full bg-emerald-400';
    text.textContent = 'En línea';
    syncPendingChanges();
  } else {
    badge.className = 'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium bg-rose-500/15 text-rose-400 border border-rose-500/30';
    dot.className = 'h-2 w-2 rounded-full bg-rose-400';
    text.textContent = 'Modo Offline';
  }
}

async function updateSyncBanner() {
  const queue = await getSyncQueue();
  const banner = document.getElementById('sync-banner');
  const text = document.getElementById('sync-banner-text');
  if (queue.length > 0) {
    banner.classList.remove('hidden');
    text.textContent = `Tienes ${queue.length} cambio(s) guardado(s) localmente pendiente(s) de sincronización.`;
  } else {
    banner.classList.add('hidden');
  }
}

function updateNotifyButton() {
  const btn = document.getElementById('btn-notify-perm');
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    btn.textContent = 'Alertas Activas ✓';
    btn.classList.add('text-emerald-400');
  }
}

function escapeHTML(str) {
  return str.replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

// Prompt de instalación PWA
let deferredPrompt;
const btnInstall = document.getElementById('btn-install');
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  btnInstall.classList.remove('hidden');
});

btnInstall.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  btnInstall.classList.add('hidden');
});

window.addEventListener('online', updateNetworkUI);
window.addEventListener('offline', updateNetworkUI);

// ==========================================
// 7. INICIALIZACIÓN Y REGISTRO DE SERVICE WORKER
// ==========================================
(async function bootstrap() {
  await initDB();
  updateNetworkUI();
  updateNotifyButton();
  await updateSyncBanner();
  await renderActivities();

  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      console.log('Service Worker registrado con éxito:', reg.scope);

      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data && event.data.type === 'SYNC_COMPLETED') {
          renderActivities();
          updateSyncBanner();
        }
      });
    } catch (error) {
      console.error('Error al registrar Service Worker:', error);
    }
  }
})();