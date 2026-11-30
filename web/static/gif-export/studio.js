(() => {
  'use strict';
  const replay = window.svgReplay;
  const $ = name => document.getElementById('ds-' + name);
  const durations = new Map();
  const defaultSeconds = 24;
  const stem = name => name.replace(/\.[^./]+$/, '');
  const keyAt = index => replay.entries[index].key;
  const secondsAt = index => durations.get(keyAt(index)) ?? defaultSeconds;
  let folderName = 'svg', report = [], downloadURL = '';
  let selection = 0, importVersion = 0, loading = false, exportJob = null;

  function status(text) { $('status').textContent = text; }
  function showReport(messages) {
    $('report').textContent = messages.join('\n');
    $('report').hidden = !messages.length;
  }
  function controls() {
    const busy = Boolean(exportJob), empty = !replay.entries.length;
    const ready = !loading && replay.duration > 0;
    document.body.classList.toggle('busy', busy);
    document.body.classList.toggle('empty', empty);
    document.body.classList.toggle('unavailable', !loading && !ready);
    for (const id of ['files-btn', 'folder-btn', 'width', 'fps']) $(id).disabled = busy;
    for (const id of ['picker', 'seconds', 'apply', 'zip']) $(id).disabled = busy || empty;
    for (const id of ['play', 'seek', 'export']) $(id).disabled = busy || !ready;
    $('apply').hidden = replay.entries.length < 2;
    $('cancel').hidden = !busy;
    $('download').hidden = !ready || busy;
  }
  function clearDownload() {
    if (downloadURL) URL.revokeObjectURL(downloadURL);
    downloadURL = '';
    $('result').hidden = true;
    $('result').removeAttribute('href');
  }
  function save(blob, name, label) {
    clearDownload();
    downloadURL = URL.createObjectURL(blob);
    const link = $('result');
    link.href = downloadURL; link.download = name; link.textContent = label; link.hidden = false;
    link.click();
  }
  function populate() {
    $('picker').replaceChildren(...replay.entries.map((entry, i) => new Option(entry.key, i)));
    $('picker').value = replay.index;
    controls();
  }
  async function choose(index, autoplay = false) {
    const ticket = ++selection;
    loading = true;
    $('seconds').value = secondsAt(index); $('picker').value = index;
    replay.setDuration(secondsAt(index)); controls();
    try { await replay.select(index, autoplay); }
    finally { if (ticket === selection) { loading = false; controls(); } }
  }
  async function replaceEntries(entries, name, errors) {
    const ticket = ++selection;
    clearDownload(); durations.clear(); folderName = name || 'svg'; report = errors;
    showReport(report); loading = true;
    $('seconds').value = defaultSeconds;
    replay.setDuration(defaultSeconds);
    const ready = replay.replace(entries);
    populate();
    status(entries.length ? '' : 'Import an image and a matching SVG with the same filename stem.');
    try {
      await ready;
      if (ticket === selection && entries.length && !matchMedia('(prefers-reduced-motion: reduce)').matches) replay.play(true);
    } catch (e) {
      if (ticket === selection) status('Preview unavailable. ' + e.message);
    } finally {
      if (ticket === selection) { loading = false; controls(); }
    }
  }
  function updateSeconds() {
    const input = $('seconds');
    if (!replay.entries.length || !input.checkValidity()) return false;
    durations.set(keyAt(replay.index), input.valueAsNumber);
    replay.setDuration(input.valueAsNumber);
    return true;
  }
  $('seconds').oninput = updateSeconds;
  $('apply').onclick = () => {
    if (!updateSeconds()) return $('seconds').reportValidity();
    for (const entry of replay.entries) durations.set(entry.key, $('seconds').valueAsNumber);
    status('Duration applied to all ' + replay.entries.length + ' cases.');
  };
  $('picker').onchange = () => {
    clearDownload(); status('');
    choose(Number($('picker').value), !matchMedia('(prefers-reduced-motion: reduce)').matches)
      .catch(e => status('Preview unavailable. ' + e.message));
  };

  function importPairs(items, name) {
    if (exportJob || !items.length) return;
    const groups = new Map(), entries = [], errors = [];
    for (const {file, path} of items) {
      const ext = path.match(/\.([^./]+)$/)?.[1].toLowerCase();
      if (!ext || !/^(svg|png|jpe?g|webp|gif|avif|bmp)$/.test(ext)) continue;
      const key = stem(path);
      if (!groups.has(key)) groups.set(key, {images: [], vectors: []});
      groups.get(key)[ext === 'svg' ? 'vectors' : 'images'].push(file);
    }
    for (const [key, {images, vectors}] of groups) {
      if (images.length === 1 && vectors.length === 1) {
        entries.push({key, title: key, imageFile: images[0], svgFile: vectors[0]});
      } else {
        errors.push(key + ': found ' + images.length + ' image(s) and ' + vectors.length + ' SVG(s). One of each is required.');
      }
    }
    entries.sort((a, b) => a.key.localeCompare(b.key, 'en', {numeric: true}));
    const ready = replaceEntries(entries, name, errors);
    if (entries.length) status(entries.length === 1 ? '1 case imported.' : entries.length + ' cases imported.');
    return ready;
  }
  $('files-btn').onclick = () => $('files').click();
  $('folder-btn').onclick = () => $('folder').click();
  $('folder-btn').hidden = !('webkitdirectory' in $('folder'));
  $('files').onchange = e => {
    ++importVersion;
    const files = [...e.target.files]; e.target.value = '';
    importPairs(files.map(file => ({file, path: file.name})), 'svg');
  };
  $('folder').onchange = e => {
    ++importVersion;
    const files = [...e.target.files]; e.target.value = '';
    const root = files[0]?.webkitRelativePath.split('/')[0];
    importPairs(files.map(file => ({file, path: file.webkitRelativePath.split('/').slice(1).join('/') || file.name})), root);
  };
  async function walk(entry, prefix, items) {
    if (entry.isFile) {
      const file = await new Promise((ok, fail) => entry.file(ok, fail));
      items.push({file, path: prefix + entry.name});
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      while (true) {
        const chunk = await new Promise((ok, fail) => reader.readEntries(ok, fail));
        if (!chunk.length) break;
        for (const child of chunk) await walk(child, prefix + entry.name + '/', items);
      }
    }
  }
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', async e => {
    e.preventDefault();
    if (exportJob) return;
    const ticket = ++importVersion;
    const roots = Array.from(e.dataTransfer.items || [], item => item.webkitGetAsEntry?.()).filter(Boolean);
    if (!roots.length) return importPairs([...e.dataTransfer.files].map(file => ({file, path: file.name})), 'svg');
    try {
      const items = [];
      for (const root of roots) await walk(root, '', items);
      if (ticket !== importVersion || exportJob) return;
      const directory = roots.length === 1 && roots[0].isDirectory ? roots[0].name : '';
      if (directory) for (const item of items) item.path = item.path.slice(directory.length + 1);
      await importPairs(items, directory);
    } catch (err) { if (ticket === importVersion) status('Import failed. ' + err.message); }
  });

  function callWorker(worker, message, transfer, signal) {
    let abort;
    return new Promise((resolve, reject) => {
      abort = () => reject(new DOMException('Export cancelled.', 'AbortError'));
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, {once: true});
      worker.onerror = e => reject(new Error(e.message || 'GIF encoder failed.'));
      worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data);
      worker.postMessage(message, transfer);
    }).finally(() => signal.removeEventListener('abort', abort));
  }

  async function encodeGIF(index, width, fps, workerURL, signal, progress, seconds = secondsAt(index)) {
    if (index !== replay.index || !replay.duration || loading) await choose(index);
    replay.setDuration(seconds);
    const duration = replay.duration, frames = Math.max(2, Math.round(duration * fps));
    const totalCS = Math.round(duration * 100);
    const full = document.createElement('canvas'), small = document.createElement('canvas');
    const worker = new Worker(workerURL);
    try {
      const samples = [];
      for (const fraction of [.45, 1]) {
        if (signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
        replay.seek(fraction * duration); await replay.paintCanvas(full, width);
        small.width = Math.min(560, width);
        small.height = Math.max(1, Math.round(full.height * small.width / width));
        const ctx = small.getContext('2d', {willReadFrequently: true});
        ctx.drawImage(full, 0, 0, small.width, small.height);
        samples.push(ctx.getImageData(0, 0, small.width, small.height).data);
      }
      const sample = new Uint8Array(samples[0].length + samples[1].length);
      sample.set(samples[0]); sample.set(samples[1], samples[0].length);
      const stage = $('stage').getBoundingClientRect(), ref = $('ref-sheet').parentElement.getBoundingClientRect();
      const fixedUntil = Math.floor((ref.right - stage.left) * width / stage.width);
      await callWorker(worker, {type:'init', width, height:full.height, fixedUntil, sample:sample.buffer}, [sample.buffer], signal);
      const ctx = full.getContext('2d');
      for (let n = 0; n < frames; n++) {
        if (signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
        replay.seek(n === frames - 1 ? duration : n * duration / frames);
        await replay.paintCanvas(full, width);
        const rgba = ctx.getImageData(0, 0, width, full.height).data.buffer;
        const delay = 10 * (Math.round((n + 1) * totalCS / frames) - Math.round(n * totalCS / frames));
        await callWorker(worker, {type:'frame', rgba, delay}, [rgba], signal);
        progress(Math.round((n + 1) * 100 / frames));
      }
      return new Uint8Array((await callWorker(worker, {type:'finish'}, [], signal)).gif);
    } finally {
      worker.terminate(); full.width = small.width = 1;
    }
  }

  async function exportCases(batch, settings) {
    if (exportJob || !replay.entries.length) return;
    if (!settings && !updateSeconds()) return $('seconds').reportValidity();
    const selected = replay.index, position = replay.time, playing = replay.playing;
    const {index = selected, width = Number($('width').value), fps = Number($('fps').value), seconds} = settings || {};
    const indices = batch ? replay.entries.map((_, i) => i) : [index];
    const job = new AbortController();
    exportJob = job; ++importVersion;
    replay.play(false); clearDownload(); controls(); showReport(report);
    const workerURL = URL.createObjectURL(new Blob(['(', runGifEncoder.toString(), ')();'], {type:'text/javascript'}));
    const errors = [], parts = [];
    let done = 0;
    try {
      const zip = batch ? new fflate.Zip((error, bytes) => {
        if (error) throw error;
        parts.push(new Blob([bytes]));
      }) : null;
      for (const [slot, index] of indices.entries()) {
        const key = keyAt(index);
        const progress = pct => status('Exporting ' + (batch ? (slot + 1) + ' / ' + indices.length + ' · ' : '') + key + ' · ' + pct + '%');
        progress(0);
        try {
          const data = await encodeGIF(index, width, fps, workerURL, job.signal, progress, seconds);
          if (job.signal.aborted) throw new DOMException('Export cancelled.', 'AbortError');
          if (zip) {
            const entry = new fflate.ZipPassThrough(key + '.gif');
            zip.add(entry); entry.push(data, true);
          } else {
            save(new Blob([data], {type: 'image/gif'}), key.split('/').at(-1) + '.gif', 'Download GIF');
          }
          done++;
        } catch (err) {
          if (job.signal.aborted || !batch) throw err;
          errors.push(key + ': ' + err.message);
        }
      }
      if (zip && done) {
        zip.end();
        save(new Blob(parts, {type: 'application/zip'}), folderName + '-gif.zip', 'Download ZIP');
      }
      status(done ? (batch ? done + (done === 1 ? ' GIF exported.' : ' GIFs exported.') : 'GIF ready.') : 'No GIFs were exported.');
      showReport([...report, ...errors]);
      return done > 0;
    } catch (err) {
      status(job.signal.aborted ? 'Export cancelled.' : 'Export failed. ' + err.message);
    } finally {
      URL.revokeObjectURL(workerURL);
      try {
        if (replay.index !== selected || !replay.duration) await choose(selected);
        else if (settings) replay.setDuration(secondsAt(selected));
        replay.seek(position);
        if (playing && replay.duration) replay.play(true);
      } catch { /* Keep the export result or error available. */ }
      exportJob = null; controls();
    }
  }
  $('export').onclick = () => exportCases(false);
  $('zip').onclick = () => exportCases(true);
  $('cancel').onclick = () => { exportJob?.abort(); };

  // Keep the archive's automation entry point on the same encoder as the buttons.
  window.svgStudio = {
    async downloadGIF(index, width, fps, seconds) {
      if (exportJob) throw new Error('An export is already running.');
      if (!Number.isInteger(index) || !replay.entries[index]) throw new RangeError('Unknown case.');
      if (!Number.isInteger(width) || width < 16 || width > 65535) throw new RangeError('Width must be 16–65535 pixels.');
      if (!Number.isInteger(fps) || fps < 1 || fps > 50) throw new RangeError('Frame rate must be 1–50 fps.');
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 600) throw new RangeError('Duration must be 1–600 seconds.');
      if (!await exportCases(false, {index, width, fps, seconds})) throw new Error($('status').textContent);
    }
  };

  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== location.origin || event.data?.type !== 'demo-gif-input' || importVersion || exportJob) return;
    const {imageFile, svgFile} = event.data;
    const key = svgFile ? stem(svgFile.name) : '';
    replaceEntries(imageFile && svgFile ? [{key, title: key, imageFile, svgFile}] : [], 'svg', []);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && parent !== window) {
      event.preventDefault(); parent.postMessage({type:'demo-gif-close'}, location.origin);
    }
  });
  window.addEventListener('pagehide', () => { exportJob?.abort(); replay.play(false); clearDownload(); });
  new ResizeObserver(replay.resize).observe($('viewport'));
  if (parent !== window) {
    new ResizeObserver(() => {
      parent.postMessage({type:'demo-gif-size', height:Math.ceil(document.body.getBoundingClientRect().height)}, location.origin);
    }).observe(document.body);
  }
  controls();
})();
