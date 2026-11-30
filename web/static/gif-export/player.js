(() => {
  'use strict';
  const $ = name => document.getElementById('ds-' + name);
  let cases = [];
  // Scope imported SVG styles and fragment IDs to the artwork.
  const shadow = $('art').attachShadow({mode: 'closed'});
  const sizing = document.createElement('style');
  sizing.textContent = '.art, .art > svg {display:block; width:100%; height:100%;}';
  const art = document.createElement('div');
  art.className = 'art';
  shadow.append(sizing, art);
  const ns = 'http://www.w3.org/2000/svg';
  const drawingTags = new Set('path line circle ellipse rect polyline polygon text use image'.split(' '));
  const resources = 'defs,clipPath,mask,pattern,marker,symbol,filter,linearGradient,radialGradient';
  const clamp = (n, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, n));
  const smooth = x => x * x * (3 - 2 * x);
  const mix = (a, b, f) => a + (b - a) * f;
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const pair = p => p.x.toFixed(2) + ' ' + p.y.toFixed(2);
  const two = n => String(n).padStart(2, '0');
  const timecode = t => two(Math.floor(t / 60)) + ':' + two(Math.floor(t % 60));
  let current = 0, scene = null, code = null, position = 0, playing = false, frame = 0, generation = 0;
  let timeOrigin = 0, fileURL = '', activeIndex = -1, closedCount = 0;
  let requestedDuration = 24;

  function firstAfter(array, value, key) {
    let lo = 0, hi = array.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (array[mid][key] <= value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // Walk the parsed elements and the original markup together. Offsets refer to
  // the supplied source, including comments, whitespace and repeated tags on a line.
  function paintElements(root, source) {
    const nodes = [root, ...root.querySelectorAll('*')], stack = [], result = [];
    const markup = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:[^<>"']|"[^"]*"|'[^']*')+>/g;
    let index = 0;
    for (const token of source.matchAll(markup)) {
      const s = token[0], end = token.index + s.length;
      if (s[1] === '!' || s[1] === '?') continue;
      if (s[1] === '/') {
        stack.pop().end = end;
        continue;
      }
      const node = nodes[index++];
      const item = {node, start: token.index, end};
      if (drawingTags.has(node.localName) && !node.closest(resources) &&
          !node.parentElement?.closest('text') && getComputedStyle(node).display !== 'none') result.push(item);
      if (!s.endsWith('/>')) stack.push(item);
    }
    return result;
  }

  // Clip pen travel to the visible artboard, including the portions of the
  // nested 1024-square drawing that the supplied outer SVG crops away.
  function clipLine(a, b, height) {
    if (a.x >= 0 && a.x <= 1000 && b.x >= 0 && b.x <= 1000 &&
        a.y >= 0 && a.y <= height && b.y >= 0 && b.y <= height) return [a, b];
    const dx = b.x - a.x, dy = b.y - a.y;
    let lo = 0, hi = 1;
    for (const [p, q] of [[-dx, a.x], [dx, 1000 - a.x], [-dy, a.y], [dy, height - a.y]]) {
      if (Math.abs(p) < 1e-9) { if (q < -1e-6) return null; continue; }
      if (p < 0) lo = Math.max(lo, q / p);
      else hi = Math.min(hi, q / p);
      if (lo > hi) return null;
    }
    return [{x: a.x + dx * lo, y: a.y + dy * lo}, {x: a.x + dx * hi, y: a.y + dy * hi}];
  }

  function routeFor(node, inverse, height) {
    const matrix = inverse.multiply(node.getScreenCTM());
    const scale = Math.max(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
    const vertices = [], commands = [];
    let total = 0, penLength = 0, previous = null;
    function add(p, penUp) {
      const d = previous ? distance(p, previous) : 0;
      if (previous && d < .002 && !penUp) return;
      total += d * (penUp ? .55 : 1);
      if (!penUp) penLength += d;
      vertices.push({x: p.x, y: p.y, at: total, penUp});
      commands.push((penUp ? 'M' : 'L') + pair(p));
      previous = p;
    }
    function addSegment(a, b, split) {
      const clipped = clipLine(a, b, height);
      if (!clipped) return;
      if (split || !previous || distance(previous, clipped[0]) > .02) add(clipped[0], true);
      add(clipped[1], false);
    }
    function sample(shape) {
      const len = shape.getTotalLength();
      if (!(len > 0)) return;
      const steps = clamp(Math.ceil(len * scale / 2), 5, 4000);
      let local = shape.getPointAtLength(0), last = local.matrixTransform(matrix), split = true;
      for (let i = 1; i <= steps; i++) {
        const nextLocal = shape.getPointAtLength(len * i / steps);
        const next = nextLocal.matrixTransform(matrix);
        // A relative moveto in a compound path can jump between two samples.
        if (distance(local, nextLocal) > len / steps * 1.35 + .01) split = true;
        else { addSegment(last, next, split); split = false; }
        local = nextLocal;
        last = next;
      }
    }
    let box = null;
    if (typeof node.getTotalLength === 'function') {
      const d = node.localName === 'path' ? node.getAttribute('d') || '' : '';
      const parts = d.split(/(?=M)/);
      if (parts.length > 1) {
        const scratch = document.createElementNS(ns, 'path');
        $('scratch').append(scratch);
        for (const part of parts) {
          if (!part.trim()) continue;
          scratch.setAttribute('d', part);
          sample(scratch);
        }
        scratch.remove();
      } else sample(node);
    } else {
      // Text is written across its glyphs. A <use> stamps the actual referenced
      // artwork with a moving reveal, retaining its paints, filter and transform.
      box = node.getBBox();
      const y = box.y + box.height * (node.localName === 'text' ? .72 : .5);
      const a = new DOMPoint(box.x, y).matrixTransform(matrix);
      const b = new DOMPoint(box.x + box.width, y).matrixTransform(matrix);
      addSegment(a, b, true);
    }
    return {vertices, commands, length: total, penLength, box, scale};
  }

  function makeScene(root, source, height) {
    const items = paintElements(root, source);
    const inverse = $('trace').getScreenCTM().inverse();
    let last = {x: 65, y: height * .12}, weight = 0;
    for (const item of items) {
      const node = item.node, style = getComputedStyle(node);
      const route = routeFor(node, inverse, height);
      item.route = route;
      item.style = node.getAttribute('style');
      item.opacity = Number(style.opacity);
      item.stroke = style.stroke === 'none' || style.stroke.startsWith('url(') ? '#177851' : style.stroke;
      item.width = style.stroke === 'none' ? 2.65 : clamp(parseFloat(style.strokeWidth) * route.scale, 1.9, 10);
      item.from = last;
      item.first = route.vertices[0] || last;
      item.last = route.vertices.at(-1) || item.first;
      const gap = distance(last, item.first);
      item.move = gap < 3 ? .025 : .085 + .48 * Math.sqrt(Math.min(1.5, gap / 950));
      item.draw = route.length ? .135 + .00175 * Math.min(route.length, 1600) +
        .00045 * Math.max(0, Math.min(route.length, 3800) - 1600) : .06;
      item.settle = style.fill !== 'none' && route.penLength > 150 ? .20 : .085;
      weight += item.move + item.draw + item.settle;
      last = item.last;
    }
    for (const item of items) hide(item);
    const model = {items, source, weight};
    retime(model);
    return model;
  }

  function retime(model) {
    const total = requestedDuration || 3.2 + clamp(18 + model.items.length * .23, 29, 95);
    model.duration = total;
    model.intro = Math.min(1.05, total * .055);
    const tail = Math.min(2.15, total * .12);
    const scale = (total - model.intro - tail) / (model.weight || 1);
    let t = model.intro;
    for (const item of model.items) {
      item.at = t; item.downAt = t += item.move * scale;
      item.paintedAt = t += item.draw * scale; item.done = t += item.settle * scale;
    }
    model.end = t;
  }

  function restore(item) {
    if (item.style === null) item.node.removeAttribute('style');
    else item.node.setAttribute('style', item.style);
  }
  function hide(item) {
    restore(item);
    item.node.style.visibility = 'hidden';
  }

  function buildCode(source) {
    const pane = $('code'), clip = $('code-clip');
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = '15px ' + getComputedStyle(document.documentElement).getPropertyValue('--mono');
    const columns = Math.max(16, Math.floor((pane.clientWidth - 26) / ctx.measureText('0').width));
    const tokens = [];
    const re = /<!--[\s\S]*?-->|<\/?[\w:.-]+|[\w:.-]+(?=\s*=)|"[^"]*"|'[^']*'|\/?>/g;
    for (const m of source.matchAll(re)) {
      const s = m[0];
      const cls = s.startsWith('<!--') ? 'comment' : s.startsWith('<') || s.endsWith('>') ? 'tag'
        : s[0] === '"' || s[0] === "'" ? 'value' : 'attr';
      tokens.push({start: m.index, end: m.index + s.length, cls});
    }
    const rows = [], fragment = document.createDocumentFragment(), lines = source.split('\n');
    let offset = 0, token = 0;
    lines.forEach((line, lineNo) => {
      let col = 0;
      do {
        let stop = Math.min(col + columns, line.length);
        if (stop < line.length) {
          const space = line.lastIndexOf(' ', stop - 1);
          if (space > col + columns * .60) stop = space + 1;
        }
        const start = offset + col, end = offset + stop;
        const row = document.createElement('div'), txt = document.createElement('span');
        row.className = 'code-row'; txt.className = 'txt';
        let at = start;
        while (at < end) {
          while (token < tokens.length && tokens[token].end <= at) token++;
          const tok = tokens[token];
          if (!tok || tok.start >= end) { txt.append(source.slice(at, end)); break; }
          if (tok.start > at) { txt.append(source.slice(at, tok.start)); at = tok.start; }
          const span = document.createElement('span');
          span.className = tok.cls;
          span.textContent = source.slice(at, Math.min(end, tok.end));
          txt.append(span); at = Math.min(end, tok.end);
        }
        row.append(txt); fragment.append(row);
        rows.push({start, end, line: lineNo + 1, row, txt});
        col = stop;
      } while (col < line.length);
      offset += line.length + 1;
    });
    clip.replaceChildren(fragment);
    return {rows, lines: lines.length, active: -1, width: pane.clientWidth};
  }

  function emit(offset) {
    code.offset = offset;
    const {rows} = code;
    const i = Math.max(0, firstAfter(rows, offset, 'start') - 1);
    const row = rows[i], changed = i !== code.active;
    if (changed) {
      if (code.active >= 0) {
        rows[code.active].row.classList.remove('active');
        rows[code.active].txt.style.removeProperty('width');
      }
      row.row.classList.add('active'); code.active = i;
      $('code-clip').style.height = (i + 1) * 23 + 'px';
      $('code').scrollTop = Math.max(0, (i + 1) * 23 - $('code').clientHeight);
    }
    row.txt.style.width = clamp(offset - row.start, 0, row.end - row.start) + 'ch';
  }

  function pointOnRoute(route, fraction) {
    const vertices = route.vertices, target = route.length * fraction;
    const k = Math.min(firstAfter(vertices, target, 'at'), vertices.length - 1);
    const b = vertices[k], a = vertices[Math.max(0, k - 1)];
    const f = b.at === a.at ? 1 : (target - a.at) / (b.at - a.at);
    const p = {x: mix(a.x, b.x, f), y: mix(a.y, b.y, f)};
    return {p, k, penUp: b.penUp};
  }

  function travel(from, to, q) {
    const f = smooth(q), dx = to.x - from.x, dy = to.y - from.y;
    const bend = .10 * Math.sin(Math.PI * f);
    return {x: mix(from.x, to.x, f) - dy * bend, y: mix(from.y, to.y, f) + dx * bend};
  }

  function cursor(p, down, opacity) {
    $('cursor').setAttribute('transform', 'translate(' + pair(p) + ') scale(1.25)');
    $('cursor').style.opacity = opacity;
    $('contact').style.opacity = down ? '1' : '0';
  }

  function guide(item, path, alpha) {
    for (const id of ['guide', 'guide-edge']) {
      const el = $(id);
      el.setAttribute('d', path);
      el.style.opacity = alpha * (id === 'guide' ? 1 : .72);
    }
    if (item && path) {
      $('guide').setAttribute('stroke', item.stroke);
      $('guide').setAttribute('stroke-width', item.width);
      $('guide-edge').setAttribute('stroke-width', item.width + 2.6);
    }
  }

  function drawItem(item, fraction, ink) {
    const route = item.route;
    if (!route.vertices.length) { guide(null, '', 0); cursor(item.first, false, 0); return; }
    const q = .78 * fraction + .22 * smooth(fraction);
    const {p, k, penUp} = pointOnRoute(route, q);
    if (route.box) {
      // Referenced artwork and glyphs keep their exact native shape as the pen passes.
      const box = route.box, rect = scene.revealRect;
      rect.setAttribute('x', box.x - 2); rect.setAttribute('y', box.y - 2);
      rect.setAttribute('height', box.height + 4); rect.setAttribute('width', (box.width + 4) * q);
      item.node.style.visibility = 'visible';
      item.node.style.clipPath = 'url(#' + scene.clipID + ')';
      guide(null, '', 0);
    } else {
      const d = route.commands.slice(0, k).join(' ') + (penUp ? 'M' : 'L') + pair(p);
      guide(item, d, 1 - ink);
      if (ink) {
        item.node.style.visibility = 'visible';
        item.node.style.opacity = item.opacity * ink;
      } else item.node.style.visibility = 'hidden';
    }
    cursor(p, !penUp, 1);
  }

  function seek(seconds) {
    if (!scene) return;
    position = clamp(seconds, 0, scene.duration);
    const t = position, items = scene.items;
    const i = firstAfter(items, t, 'done');
    const displayRoot = t >= scene.end ? scene.pristine : scene.root;
    if (art.firstElementChild !== displayRoot) art.replaceChildren(displayRoot);
    if (activeIndex !== i) {
      if (activeIndex >= 0 && activeIndex < items.length) hide(items[activeIndex]);
      for (let j = closedCount; j < i; j++) restore(items[j]);
      for (let j = i; j < closedCount; j++) hide(items[j]);
      activeIndex = i; closedCount = i;
    }
    let offset;
    if (!items.length || t >= scene.end) {
      const q = t >= scene.duration ? 1 : clamp((t - scene.end) / Math.min(.52, scene.duration - scene.end));
      offset = Math.round(mix(items.at(-1)?.end || 0, scene.source.length, q));
      guide(null, '', 0);
      if (items.length) cursor(items.at(-1).last, false, 1 - smooth(q));
      else cursor({x: 0, y: 0}, false, 0);
    } else if (t < scene.intro) {
      offset = Math.round(items[0].start * t / scene.intro);
      guide(null, '', 0); hide(items[0]);
      cursor(items[0].from, false, clamp(t * 4));
    } else {
      const item = items[i], prev = i ? items[i - 1].end : item.start;
      if (t < item.downAt) {
        const q = clamp((t - item.at) / (item.downAt - item.at));
        hide(item); guide(null, '', 0);
        cursor(travel(item.from, item.first, q), false, 1);
        offset = Math.round(mix(prev, item.start, q));
      } else {
        const q = clamp((t - item.downAt) / (item.paintedAt - item.downAt));
        const ink = smooth(clamp((t - item.paintedAt) / (item.done - item.paintedAt)));
        drawItem(item, q, ink);
        offset = Math.round(mix(item.start, item.end, q));
      }
    }
    emit(offset);
    const f = t / scene.duration;
    $('seek').value = f;
    $('time').textContent = timecode(t);
  }

  function play(want) {
    playing = want;
    cancelAnimationFrame(frame);
    $('play').setAttribute('aria-label', want ? 'Pause replay' : 'Play replay');
    $('play-icon').setAttribute('d', want ? 'M5 4h5v16H5ZM14 4h5v16h-5Z' : 'M6 3.6 20 12 6 20.4Z');
    if (!want || !scene) return;
    if (position >= scene.duration) seek(0);
    timeOrigin = performance.now() - position * 1000;
    const tick = now => {
      seek((now - timeOrigin) / 1000);
      if (position >= scene.duration) play(false);
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }

  function resize() {
    const viewport = $('viewport'), stage = $('stage');
    const factor = Math.min(viewport.clientWidth / 1600, viewport.clientHeight / (parseFloat(stage.style.height) || 400));
    stage.style.transform = 'translate(-50%,-50%) scale(' + factor + ')';
    if (scene && code.width !== $('code').clientWidth) {
      code = buildCode(scene.source); seek(position);
    }
  }

  // Paint the same three layers on a clean canvas. SVG image decoding keeps
  // native curves, clip paths, paints and filters at the selected GIF resolution.
  async function paintCanvas(canvas, width) {
    const stage = $('stage').getBoundingClientRect(), units = 1600 / stage.width;
    const height = Math.max(2, 2 * Math.ceil(parseFloat($('stage').style.height) * width / 3200));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d', {alpha: false, willReadFrequently: true});
    const scale = width / 1600;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1600, height / scale);
    function box(id) {
      const b = $(id).getBoundingClientRect();
      return [(b.x - stage.x) * units, (b.y - stage.y) * units, b.width * units, b.height * units];
    }
    ctx.drawImage($('ref'), ...box('ref-sheet'));
    const rect = box('sheet'), serial = new XMLSerializer();
    const markup = el => serial.serializeToString(el);
    const h = scene.normalizedHeight;
    const style = /[\u0e00-\u0e7f]/.test(scene.source) ? '<style><![CDATA[' + document.getElementById('ds-fonts').textContent + ']]></style>' : '';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + Math.ceil(rect[2] * scale) + '" height="' + Math.ceil(rect[3] * scale) +
      '" viewBox="0 0 1000 ' + h + '" preserveAspectRatio="none">' + style +
      '<svg width="1000" height="' + h + '" viewBox="0 0 ' + scene.svgW + ' ' + scene.svgH + '">' +
      markup(art.firstElementChild) + '</svg>' + markup($('guide-edge')) + markup($('guide')) + markup($('cursor')) + '</svg>';
    const url = URL.createObjectURL(new Blob([svg], {type: 'image/svg+xml'}));
    try {
      const img = new Image(); img.src = url;
      await img.decode(); ctx.drawImage(img, ...rect);
    } finally { URL.revokeObjectURL(url); }
    const area = box('code'), scroll = $('code').scrollTop;
    ctx.save(); ctx.beginPath(); ctx.rect(...area); ctx.clip();
    ctx.font = '15px ' + getComputedStyle(document.documentElement).getPropertyValue('--mono');
    ctx.textBaseline = 'alphabetic';
    const colors = {tag:'#105b64', attr:'#603d71', value:'#815126', comment:'#65736c'};
    for (let i = Math.max(0, Math.floor(scroll / 23)); i <= code.active; i++) {
      const row = code.rows[i], y = area[1] + i * 23 - scroll + 16;
      if (y > area[1] + area[3] + 16) break;
      let x = area[0] + 14, remaining = Math.min(row.end, code.offset) - row.start;
      for (const node of row.txt.childNodes) {
        if (remaining <= 0) break;
        const str = node.textContent.slice(0, remaining);
        ctx.fillStyle = colors[node.className] || '#26313a';
        ctx.fillText(str, x, y); x += ctx.measureText(str).width; remaining -= str.length;
      }
      if (i === code.active) { ctx.fillStyle = '#147653'; ctx.fillRect(x + 1, y - 13, 1.5, 16); }
    }
    ctx.restore();
    return canvas;
  }

  async function select(index, autoplay = false) {
    const ticket = ++generation;
    play(false); scene = null;
    current = (index + cases.length) % cases.length;
    const asset = cases[current];
    const source = await asset.svgFile.text();
    if (ticket !== generation) return;
    $('title').textContent = asset.title;
    $('ref').alt = 'Original image: ' + asset.imageFile.name;
    if ($('ref').src.startsWith('blob:')) URL.revokeObjectURL($('ref').src);
    $('ref').src = URL.createObjectURL(asset.imageFile);
    const parser = new DOMParser();
    let xml = parser.parseFromString(source, 'image/svg+xml');
    if (xml.documentElement.localName === 'svg' && !xml.documentElement.namespaceURI)
      xml = parser.parseFromString(source.replace(/<svg(?=[\s>])/, '<svg xmlns="' + ns + '"'), 'image/svg+xml');
    if (xml.querySelector('parsererror')) throw new Error(asset.svgFile.name + ' contains invalid SVG markup.');
    if (xml.documentElement.localName !== 'svg') throw new Error(asset.svgFile.name + ' has no SVG root element.');
    for (const el of xml.querySelectorAll('*')) {
      if (el.localName.toLowerCase() === 'script') { el.textContent = ''; el.setAttribute('type', 'application/x-inert'); }
      for (const attr of [...el.attributes]) {
        if (/^on/i.test(attr.name) || (attr.localName === 'href' && /^\s*javascript:/i.test(attr.value))) el.removeAttributeNode(attr);
      }
    }
    const root = document.importNode(xml.documentElement, true);
    art.replaceChildren(root);
    // Measure the prescribed viewport, even for SVGs with only a viewBox or a percentage size.
    const specified = axis => root.hasAttribute(axis) && !root.getAttribute(axis).includes('%') ? root[axis].baseVal.value : 0;
    if (fileURL) URL.revokeObjectURL(fileURL);
    fileURL = URL.createObjectURL(new Blob([source], {type: 'image/svg+xml'}));
    $('download').href = fileURL; $('download').download = asset.svgFile.name;
    try { await Promise.all([$('ref').decode(), document.fonts.ready, document.fonts.load('15px "Replay Thai"', 'ก')]); }
    catch (e) { if (ticket !== generation) return; throw e; }
    if (ticket !== generation) return;
    const w = $('ref').naturalWidth, h = $('ref').naturalHeight;
    const vb = root.viewBox.baseVal;
    const svgW = specified('width') || vb.width || w, svgH = specified('height') || vb.height || h;
    const normalizedHeight = 1000 * svgH / svgW;
    $('ref-sheet').style.aspectRatio = w + ' / ' + h;
    $('sheet').style.aspectRatio = svgW + ' / ' + svgH;
    const boardWidth = $('sheet').parentElement.clientWidth;
    $('stage').style.height = clamp(boardWidth * Math.max(h / w, svgH / svgW), 110, 900) + 'px';
    resize();
    for (const [id, ratio] of [['ref-sheet', w / h], ['sheet', svgW / svgH]]) {
      $(id).style.maxWidth = 'calc(100cqh * ' + ratio + ')';
    }
    $('trace').setAttribute('viewBox', '0 0 1000 ' + normalizedHeight);
    $('mouse').setAttribute('viewBox', '0 0 1000 ' + normalizedHeight);
    const defs = document.createElementNS(ns, 'defs'), cp = document.createElementNS(ns, 'clipPath'), rect = document.createElementNS(ns, 'rect');
    let clipID = 'ds-writing-window';
    while (shadow.getElementById(clipID)) clipID += '-';
    cp.id = clipID; cp.append(rect); defs.append(cp);
    // Index the original tags before adding the temporary writing clip.
    const pristine = root.cloneNode(true);
    const prepared = makeScene(root, source, normalizedHeight);
    Object.assign(prepared, {pristine, root, svgW, svgH, normalizedHeight, clipID, revealRect: rect});
    root.append(defs);
    code = buildCode(source); scene = prepared;
    activeIndex = -1; closedCount = 0;
    $('duration').textContent = timecode(scene.duration);
    seek(0);
    document.dispatchEvent(new Event('replayselected'));
    if (autoplay) play(true);
    return scene.duration;
  }

  $('play').onclick = () => play(!playing);
  $('seek').oninput = e => { if (scene) { seek(Number(e.target.value) * scene.duration); timeOrigin = performance.now() - position * 1000; } };
  document.addEventListener('keydown', e => {
    if (e.code === 'Space' && !document.body.classList.contains('busy') && !['INPUT', 'BUTTON', 'SELECT', 'A'].includes(e.target.tagName)) {
      e.preventDefault(); play(!playing);
    }
  });
  addEventListener('resize', resize);
  resize();
  function replaceCases(entries) {
    cases = entries; current = 0;
    if (entries.length) return select(0);
    play(false); ++generation; scene = null;
    if ($('ref').src.startsWith('blob:')) URL.revokeObjectURL($('ref').src);
    if (fileURL) URL.revokeObjectURL(fileURL);
    fileURL = ''; $('ref').removeAttribute('src'); $('download').removeAttribute('href');
    art.replaceChildren(); $('code-clip').replaceChildren(); guide(null, '', 0);
    cursor({x:0,y:0}, false, 0);
    return Promise.resolve(0);
  }
  window.svgReplay = {
    select, seek, play, resize,
    get playing() { return playing; }, get entries() { return cases; }, get index() { return current; }, get time() { return position; },
    replace: replaceCases,
    setDuration(value) {
      requestedDuration = value;
      if (!scene) return;
      const fraction = position / scene.duration;
      retime(scene); $('duration').textContent = timecode(scene.duration); seek(fraction * scene.duration);
      timeOrigin = performance.now() - position * 1000;
    },
    paintCanvas,
    get duration() { return scene?.duration || 0; },
    get count() { return scene?.items.length || 0; }
  };
})();
